# Engine types and seams

This page shows which part of the target engine owns each action. The tables pair today’s code with the proposed types, and the final list collects the choices that need your answer.

Any plugin can call [run.start](names.md#name-run-start) with an instance, workflow name, stable key and text. The plugin decides when to start and saves its delivery position. The engine writes the run.

[Types](types.ts) describe the public shapes. [Requests](requests.ts) define their payloads, successes, errors and streams. [Examples](examples.ts) and a [workflow](workflow.ts) type-check against those declarations with `NODE_OPTIONS= command npx tsc -p target --noEmit`.

See [contract closure](contracts.md) for the identity and recovery boundaries under review and the remaining owner choices.

## How to review

Struck-through rows are gone in the target.

[Features](features.md) lists current behavior. [Rulings](rulings.md) explains the boundaries, [design checks](unsures.md) gives examples to test them, and the [migration plan](plan.md) shows task dependencies. The [decisions](decisions.md) explain each choice. The [names reference](names.md) gives each name, type, caller and source location.

## Words

| Word | Meaning |
| --- | --- |
| [Instance](names.md#name-instance) | One configured project. It provides workflows and stores their runs. |
| [Workflow](names.md#name-type-workflow) | A named set of steps and rules for moving between them. |
| [Run](names.md#name-run) | One execution of a workflow in an instance. The engine saves its current step and state. |
| [Step](names.md#name-step) | One part of the workflow. See [step kinds and outcomes](steps.md). It can ask an agent to work, run a command or wait for a person. |
| [Attempt](names.md#name-attempt) | One try at a step. A retry gives the step another attempt. |
| [Session](names.md#name-session) | An agent attempt can open or resume harness sessions, while a human wait opens none. [session.end](names.md#name-session-end) calls the engine verb `cancel`, which interrupts active work and asks how to continue. |
| [Plugin](names.md#name-defineplugin) and [source](names.md#name-source) | A plugin adds behavior through requests or hooks. A plugin acts as a source when it decides to send work to the engine. |
| [Sandbox runner](names.md#name-sandbox-runner) | The plugin that opens a workspace and runs commands there. The engine asks it to run work for a step. |
| [Subject](names.md#name-type-subject) | This pair tells the engine which plugin owns an item and where the run reports its status and replies. For GitHub issue 7 it is `{ plugin: 'github', id: '7' }`. Runs can be found for that item. The host refuses a tracker write when the selected plugin differs from the saved owner. A tracker can also save a more precise reply thread. In the target a timer could start a run with no external item (inferred). |
| [Key](names.md#name-key) | The calling plugin chooses a stable ID for one action, such as a GitHub delivery or comment ID. It sends the same ID if it loses the reply, even after restart. A repeated start returns the saved run when its input matches. A change with the same ID adds no second call to its trace. The ID matters across restarts for as long as those records are kept. |

<!-- code: src/instance.ts src/workflow.ts src/run/steps.ts src/run/attempt.ts src/engine.ts src/verbs.ts src/event.ts src/run/start.ts -->

The [word names decision](decisions.md#d47-word-names) lists the options for each word.

## System hierarchy

An instance supplies the workflows its engine runs, and plugins work alongside the engine.

```text
[instance]
    +--> [engine] <---- requests and hooks ----> [plugins]
    +--> [workflows]
              +--> [runs of a workflow]
                       +--> [steps visited by a run]
                                  +--> [attempts at a step]
                                            +--> [harness sessions, if needed]
```

This target flow follows an agent step and shows where a caller can interrupt work or answer a wait (inferred).

```text
[plugin] --run.start--> [engine stores run]
                                |
                                v
                    [scheduler picks ready run]
                                |
                                v
                    [engine selects current step]
                                |
                                v
                      [active attempt] <--cancel-- [engine] <--session.end
                                |
                                v
                         [harness session] --tool.call--> [plugin]
                                |
                                v
                            [outcome] --> [next step or end]

[plugin] --run.tell--> [engine answers human wait] --> [next step input]
```

These arrows show who calls whom in the target design (inferred).

```text
[tracker] --run.start, run.tell--> [engine] <--run.read, run.list-- [Studio]
[engine] --status.changed: run running -> waiting, with current step--> [tracker]
[engine] --session.prepare, session.finish--> [harness]
[engine] --workspace.open--> [sandbox runner]
[engine] --command.run (sandbox: execute one process)--> [sandbox runner]
[engine] --git.readHead--> [git plugin]
```

Tracker calls use [run.start](names.md#name-run-start), [run.tell](names.md#name-run-tell) and [status.changed](names.md#name-status-changed). Studio reads through [run.read](names.md#name-run-read) and [run.list](names.md#name-run-list). Agent work uses [tool.call](names.md#name-tool-call), [session.prepare](names.md#name-session-prepare), [session.finish](names.md#name-session-finish), [workspace.open](names.md#name-workspace-open) and [command.run](names.md#name-command-run). Git owns [git.readHead](names.md#name-git-readhead).

**Today.** In `src/run/settle.ts` and `src/requests.ts:177`, the engine sends [status.changed](names.md#name-status-changed) when a run starts or its status or step changes. Run status is `running`, `waiting`, `done` or `stopped`. The plugin gets the current `RunView` and, when available, the previous `{ status, step }` in `from`. GitHub updates the issue status and header. The board plugin sets the card's status field. A plugin can reply with a [watch](names.md#name-watch) to hear again when a condition on measured totals starts or stops passing. The engine logs failed deliveries and retries them on a later scan. <!-- code: src/record.ts src/requests.ts src/run/settle.ts src/run/live.ts src/plugins/github.ts src/plugins/board.ts -->

<!-- code: src/run/start.ts src/run/scan.ts src/run/steps.ts src/run/attempt.ts src/engine.ts src/plugins/git/requests.ts -->

## Scheduler

**Today.** The scan reads issues and saved runs in `src/run/scan.ts:49`. Capacity and lock rules live in `src/run/pool.ts`, and recovery runs through `src/run/sync.ts:405`.

| Part | Today |
| --- | --- |
| Issue sweep | Each loop reads open issues and saved runs. It scans issue numbers held by unfinished runs or pending checks or calls first, then other open issues. It skips pull requests in the open listing. The loop sleeps for the configured interval between scans. |
| Ready work | Each issue scan finishes pending starts, processes calls, wakes parents and follows moved bases. A run with a known workflow can drive its current step when running. The engine revisits waits with a policy reason to check admission. Eligible waiting or finished runs can catch up to a moved base. Pending end checks also get a turn. |
| Capacity | The graph defaults to two concurrent issue scans and two harness sessions. The parallel limit also caps checkout and shell operations. A continuous loop can share a `--parallel` cap across instances. A run waiting on a slot can still have an active driver. The router bypasses ranked slots. |
| Order | Within an issue, the engine offers ready runs oldest first. When a slot is contested, later workflow steps go first, then the earlier run start. A request can enter when its instance and shared limits allow it. An early step has no promised maximum wait (inferred). |
| Locks | One loop holds the checkout lock. Within the loop, one scan at a time holds the gate for an issue number. Starts also lock that issue in the store. The pool starts at most one driver per run ID. The driver takes the [run lock](names.md#name-run-lock) and rereads the saved state before changing it. |
| Wake-ups | A human response can satisfy a wait. A child result can wake its parent. A cleared policy can admit a run. Engine-error retries start after ten minutes, double the delay and stop after five automatic retries. A GitHub rate limit delays API calls until the retry or reset time. The plugin then tries the call again. |
| Restart | The loop rebuilds its pool and gates. Its next scan reads saved runs, pending starts, calls and checks. If the run store is empty or a restore was interrupted, the tracker can supply saved records through [runs.restore](names.md#name-runs-restore). The engine fills missing records and verifies them before clearing its restore marker. |

<!-- code: bin/run.ts src/run/pool.ts src/run/scan.ts src/run/sync.ts src/run/steps.ts src/run/execute.ts src/schemas.ts src/engine.ts src/plugins/github.ts -->

The target [scheduler](names.md#name-scheduler) keeps locks, capacity, saved waits and recovery in the engine. A plugin finds external work, chooses when to call the engine and keeps its delivery cursor (inferred). Instance configuration stays fixed until restart ([D11](decisions.md#d11)); a restarted plugin initializes with that same configuration.

```text
[engine timer] --instances.changed(instance)--> [plugin checks its source]
               <---------- { due? } -----------
[plugin] --run.start / run.tell / run.check--> [engine]
                                                  |
                                                  v
                                        [lock and read saved run]
                                                  |
                                                  v
                                          [drive ready work]
```

The proposed [instances.changed](names.md#name-instances-changed) handler has the shape `(input: { instance: string }) => Promise<{ due?: number }>`. This tag currently names a discovery tick, not configuration reload, and still needs a clearer name ([D11](decisions.md#d11)). The plugin can return the next time it needs attention. [R1](rulings.md#work-intake-and-recovery) keeps a narrowed timer for the [base-change check](unsures.md#issue-sweep). A base can move after a run finishes without generating an intake event. Removing the sweep depends on proving that one check is scheduled across a restart and that cleanup still runs.

## Engine seams

The [primitives map](../primitives/primitives.json) identifies the files behind each boundary. Status compares the named boundary at the stack tip with the target. "New" rows name the closest current primitive in the Today column and a fileless target primitive in parentheses. For a removed boundary, the link shows what takes its place. Private plugin operations stay behind their owner's boundary.

The core table compares storage responsibilities. The public run projection and the admission payload both change shape, as their name entries show.

Signatures below abbreviate schema fields. `run` is an instance and run ID. `change` adds a durable key. `reason` adds why. Unary calls return promises. Stream calls yield chunks in order.

A plugin or operator sends text to the engine with `run.tell`. The engine handles it as `answer`. At a human wait, the text answers the step. If the run is busy with an agent or plugin, the engine refuses with `busy`. For an ended run that can take an answer, the engine queues the call, sets `pendingCalls` and reopens the run to handle it. If no step can answer, the engine refuses. A harness sees the text only as input to the next agent step. See the [input request name](decisions.md#d46-input-request-name). <!-- code: src/engine.ts src/run/instruction.ts src/run/sync.ts -->

### Engine core

| Today (map primitive)         | Target seam     | Signature                                                        | Status  |
| ----------------------------- | --------------- | ---------------------------------------------------------------- | ------- |
| runs > state (checkpoint fields) | [RunRecord.state](names.md#name-type-runrecord-state) | [run -> running, waiting, parked, done or stopped](types.ts#L68) | changes |
| runs > store (engine-owned files) | [RunView](names.md#name-type-runview) | [RunRecord -> RunView](types.ts#L89) | same |
| runs > lock ([run lock](names.md#name-run-lock): one writer) | [session.checked](names.md#name-session-checked) | [run, usage -> wait?, maximum?](requests.ts#L42) under the lock | same |

### Requests and hooks

| Today (map primitive)                                                   | Target seam                                     | Signature                                                                       | Status  |
| ----------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------- | ------- |
| plugins > registration (handles, hooks and provider routing) | [definePlugin](names.md#name-defineplugin) / [setup](names.md#name-setup) | [handle(request, implementation) -> void](types.ts#L32), unique tag at load | changes |
| plugins > requests | [RequestContext.call](names.md#name-type-requestcontext-call) | [RPC, payload -> typed reply](types.ts#L17), including streams | changes |
| plugins > settings (keys) | [definePlugin.settings](names.md#name-defineplugin-settings) | [locations, schema -> resolved settings](types.ts#L30) | changes |
| plugins > tools ([tool.call](names.md#name-tool-call) bridge) | [definePlugin.tools](names.md#name-defineplugin-tools) | [tool name -> description, RPC](types.ts#L40) | changes |
| ~~plugins > drafts ([drafts.freeze](names.md#name-drafts-freeze))~~ | [keep draft settlement inside its owner](names.md#name-drafts-freeze) | [RPC, payload -> reply](types.ts#L17) | removed |
| runs > start (a plugin calls the engine) | [run.start](names.md#name-run-start) | [instance, workflow, key, text -> RunView](requests.ts#L16) | changes |
| runs > schedule (per-plugin discovery) | [instances.changed](names.md#name-instances-changed) | [instance -> due?](requests.ts#L36), one discovery owner | changes |
| ~~runs > schedule ([instances.read](names.md#name-instances-read), [runs.restore](names.md#name-runs-restore))~~ | [discover per instance and recover in the engine](names.md#name-instances-changed) | [instance -> due?](requests.ts#L36) | removed |
| runs > input (send text to the engine) | [run.tell](names.md#name-run-tell) | [change, text -> RunView](requests.ts#L17) | changes |
| runs > steps > move (pass or back) | [run.move](names.md#name-run-move) | [reason, move -> RunView](requests.ts#L18) | changes |
| runs > steps > checks (saved check entries) | [result.changed](names.md#name-result-changed) | [run view, key, entry -> void](requests.ts#L41) | new |
| runs > steps > session (engine verb `cancel` interrupts active work and asks how to continue) | [session.end](names.md#name-session-end) | [reason -> RunView](requests.ts#L20) | changes |
| runs > steps > session (engine combines session hook replies) | [session.checked](names.md#name-session-checked) | [run view, usage -> wait?, maximum?](requests.ts#L42), plugin combines policies | changes |
| runs > stop (stop the workflow) | [run.stop](names.md#name-run-stop) | [reason -> RunView](requests.ts#L19) | changes |
| runs > resume | [run.resume](names.md#name-run-resume) | [change -> RunView](requests.ts#L21) | changes |
| runs > restart (restart at a step) | [run.restart](names.md#name-run-restart) | [change, step? -> RunView](requests.ts#L22) | changes |
| runs > archive (separate archive operations) | [run.archive](names.md#name-run-archive) | [change, archived -> RunView](requests.ts#L23) | changes |
| ~~runs > archive ([run.unarchive](names.md#name-run-unarchive))~~ | fold into [run.archive](names.md#name-run-archive) | [change, archived=false -> RunView](requests.ts#L23) | removed |
| runs > read (wrapped run and optional instance) | [run.read](names.md#name-run-read) | [run -> RunView](requests.ts#L25) | changes |
| runs > list (run query filters) | [run.list](names.md#name-run-list) | [instance -> RunView array](requests.ts#L26) | changes |
| runs > history (stored checks and trace) | [run.history](names.md#name-run-history) | [run -> checks, trace](requests.ts#L27) | new |
| runs > history > trace (several write shapes) | [trace.write](names.md#name-trace-write) | [change, data -> void](requests.ts#L32) | changes |
| runs > status (hooks) | [status.changed](names.md#name-status-changed) | [run view, key -> void](requests.ts#L40), one observer | changes |

### Plugin kinds

One plugin contract covers trackers, git, sandboxes and other services in the target (inferred). Their names describe the work they do. A tracker chooses when to call `run.start`, handles `status.changed` and keeps the reply thread in its own files.

| Shared primitive | Target use (inferred) | Today |
| --- | --- | --- |
| Calls and hooks | Either side can send a typed request. A plugin uses [RequestContext.call](names.md#name-type-requestcontext-call) to call the engine and registers handlers for hooks the engine sends back. A reply is a value or a stream. | The served transport supports calls in both directions. |
| Execution | The operator chooses a process or container. The plugin uses the same calls in either place. | The engine starts served groups and stops their children. |
| Files and state | Each plugin keeps its own state under [files.dir](names.md#name-files-dir). The engine stores run state. | Plugins have a data directory. |
| [Published port](names.md#name-published-port) | A plugin can serve its own clients and check who may connect. | Container settings have no field for publishing a port. |

The core loads configuration and manages plugin startup and shutdown alongside the engine in its main process ([D25](decisions.md#d25)). Configured child processes and containers are managed by that host; no additional daemon is required.

A [harness](names.md#name-harness) handles prepare and finish so the engine knows how to start an agent and read its result (U18). Studio sign-in may need a shared identity check. The [visitor access options](unsures.md#visitor-access) cover Studio and other plugins that publish ports. Visitor access is open.

<!-- code: src/serve.ts src/plugin.ts src/plugins/host.ts -->

#### SDK

The [SDK](names.md#name-sdk) is the import boundary for a plugin author (inferred). The [export sketch](sdk.ts) supplies `definePlugin`, request and hook schemas, their payload and reply types through `Rpc`, and public records such as `RunView`. A runner uses the workspace requirements schema and the same typed handlers as any plugin. Workspace and runner helpers belong here when an external caller needs them. Scheduling, locks, the writable run record and the runner's open workspace lookup stay private.

**Today.** In `package.json:8`, the package exports its root, `./plugins`, `./trackers` and `./runners`. The Modal example imports `makeBoxRunner` from the runners entry. The folder tracker and its CLI still import engine files by relative path, including dispatch and label parsing. <!-- code: package.json examples/plugins/modal/modal.ts examples/plugins/trackers/folder.ts examples/plugins/trackers/folder-cli.ts -->

[D41](decisions.md#d41) bases the SDK on actual plugin imports. Examples compile against the packed package. Tests use the same requests and hooks as shipped plugins. [U25](unsures.md#plugin-contracts) selects a sub-export so plugin and engine schemas ship together.

#### Where commands run

A sandbox runner is an ordinary plugin (U21). Its workspace lifecycle uses three handlers registered with `setup(handle)`. The runner reads its data directory, default image, cache and direct gateway settings through the plugin settings contract.

1. [workspace.open](names.md#name-workspace-open) takes the run, its workspace requirements and a read-only flag. The runner returns `{ dir, relay }` or a typed [Refused](names.md#name-type-refused) with a reason. The engine keeps the opener with the directory reference. The relay is the address the workspace uses to call tools.
2. [command.run](names.md#name-command-run) takes the directory, session, argument list, environment, credential references, network policy and timeout. It can include limits and a tool endpoint. The runner streams numbered lines and one exit with resource use.
3. [workspace.close](names.md#name-workspace-close) takes the directory. The engine calls the opener with a fresh cleanup signal after success, failure or cancellation. The reply confirms release.

**Today.** In `bin/run.ts:250`, the engine asks `whyRefused(graph)` before starting the loop. The local runner accepts the graph. A box refuses a graph that picks its own image or sets memory or CPU limits. Modal also refuses sessions without model network access, offline commands beside those sessions, or a gateway the box cannot reach over public HTTPS. <!-- code: bin/run.ts src/services.ts src/plugins/runners/remote.ts examples/plugins/modal/modal.ts -->

**Target (U21).** The runner checks requirements when the engine calls `workspace.open`. It returns `{ dir, relay }` or refuses with the unsupported requirement. Git is optional ([D10](decisions.md#d10)); preparation, saved input and outputs belong to the owning plugin. That decision still needs the preparation and recovery seams demonstrated in the plain-file, Git and other-VCS examples.

**Today.** In `src/plugins/runners/remote.ts:295`, a remote box cannot reach the relay. The agent puts calls in a fenced tools block at the end of its reply. The engine executes those calls after the session.

**Target.** Every runner must supply a reachable relay. A remote tool can refuse a call or settle an allowed write when the step passes. Reading saved process output through [command.replay](names.md#name-command-replay) remains a separate operation. <!-- code: src/plugins/runners/replay.ts src/plugins/runners/remote.ts src/run/execute.ts src/run/attempt.ts -->

**Today.** In `src/requests.ts:320`, `command.run` streams through the request registry. Opening a runner still calls its factory's `open` in a scope. The open workspace and command handler share an in-memory lookup. Scope exit releases the workspace. <!-- code: src/define.ts src/runner.ts src/sandbox.ts src/services.ts src/plugins/runners/serve.ts -->

The runner plugin owns two parts of preparing a workspace (inferred).

- A disk cache lets the runner reuse dependency copies between workspaces.
- Environment setup gives each process its tools and resolves its credential references before launch.

#### Request owners

| Work | Target seam | Signature | Today | Status |
| --- | --- | --- | --- | --- |
| runs > steps > checks | [run.check](names.md#name-run-check) | [change, checks -> RunView](requests.ts#L24), persist continuation | internal base-change follow-up | new |
| plugins > tracker > starts | [instances.changed](names.md#name-instances-changed) / [run.start](names.md#name-run-start) | [instance, workflow, key, text -> RunView](requests.ts#L16) | GitHub chooses issue triggers | changes |
| plugins > tracker > replies | [status.changed](names.md#name-status-changed) | [run view, key -> void](requests.ts#L40), resolve placement in tracker | tracker files identify the thread | same |
| ~~plugins > tracker > routing~~ | interpret at source and send [run.tell](names.md#name-run-tell) or [run.start](names.md#name-run-start) | [change, text -> RunView](requests.ts#L17) | [call.place](names.md#name-call-place), [call.list](names.md#name-call-list), [subject.start](names.md#name-subject-start) | removed |
| ~~plugins > tracker > reads~~ | [move lookup inside tracker](names.md#name-subject-read) | [instance -> due?](requests.ts#L36) | [subjects.events](names.md#name-subjects-events), [subjects.find](names.md#name-subjects-find), [subject.read](names.md#name-subject-read), [subject.context](names.md#name-subject-context), [subject.view](names.md#name-subject-view), [tracker.read](names.md#name-tracker-read) | removed |
| ~~plugins > tracker > writes~~ | [apply in tracker](names.md#name-subject-write) | [run view, key -> void](requests.ts#L40) | [subject.say](names.md#name-subject-say), [subject.write](names.md#name-subject-write), [subject.settle](names.md#name-subject-settle), [subject.close](names.md#name-subject-close) | removed |
| plugins > tracker > reviews | [keep review and merge inside the tracker](names.md#name-pull-merge) | [RPC, payload -> reply](types.ts#L17) | [pull.read](names.md#name-pull-read), [pull.review](names.md#name-pull-review), [pull.merge](names.md#name-pull-merge), [pull.export](names.md#name-pull-export) | same |
| plugins > tracker > board | [observe a saved run](names.md#name-status-changed) | [run view, key -> void](requests.ts#L40) | [github.setField](names.md#name-github-setfield) | changes |
| plugins > tracker > status | [publish from the observer](names.md#name-status-changed) | [run view, key -> void](requests.ts#L40) | [subject.status](names.md#name-subject-status), [subject.setHeader](names.md#name-subject-setheader), [subject.setStatus](names.md#name-subject-setstatus) | changes |
| plugins > tracker > access | [keep credentials, notes and write receipts in the provider](names.md#name-credential-read) | [reference -> redacted secret](requests.ts#L88) | [checkout.token](names.md#name-checkout-token), [tracker.notes](names.md#name-tracker-notes), [subject.findWrite](names.md#name-subject-findwrite) | changes |
| plugins > git | [git-owned requests](names.md#name-git-owned-requests) | [RPC, payload -> reply](types.ts#L17), workspace carries a directory | [checkout.base](names.md#name-checkout-base) and saved versions | changes |
| where commands run: sandbox runner | [workspace.open](names.md#name-workspace-open) | [run and requirements -> dir, relay](requests.ts#L71) | scoped runner factory | changes |
| ~~Runner refusal hook~~ | [workspace.open](names.md#name-workspace-open) | An open can return `Refused`. | ~~whyRefused~~ | removed |
| ~~Box tool-call replay~~ | [Tool relay](names.md#name-relay) | A session calls tools directly. | ~~Replay of fenced tool calls~~ | removed |
| plugins > sandbox > close | [workspace.close](names.md#name-workspace-close) | [dir -> void](requests.ts#L76), through opener | close the checkout | changes |
| plugins > sandbox > process | [command.run (sandbox: execute one process)](names.md#name-command-run) | [command -> stream of offset and line or exit](requests.ts#L77) | execute one process | changes |
| plugins > sandbox > replay | [command.replay](names.md#name-command-replay) | [dir, session, after -> chunk stream](requests.ts#L78) | live session output | new |
| plugins > sandbox > files | [file.read](names.md#name-file-read) | [dir, path -> base64](requests.ts#L84) | checkout operations | new |
| plugins > sandbox > files | [file.write](names.md#name-file-write) | [dir, path, base64 -> void](requests.ts#L85) | checkout operations | new |
| plugins > harness > prepare | [session.prepare](names.md#name-session-prepare) | [run view, session, input, output -> argv, env, credentials](requests.ts#L114) | command and environment | changes |
| plugins > harness > finish | [session.finish](names.md#name-session-finish) | [run view, session, exit, output -> result, question or rejection](requests.ts#L119) | parse output | changes |
| plugins > credentials | [credential.read](names.md#name-credential-read) | [reference -> redacted secret](requests.ts#L88) | credential lookup | changes |
| plugins > Studio > login | [login.check](names.md#name-login-check) | [url, headers, form? -> user, login or refusal](requests.ts#L93) | Studio sign-in | changes |
| plugins > pages | [OWNER.page.read](names.md#name-type-owner-page-read) | [instance -> views](requests.ts#L98) | pages | changes |
| plugins > CLI | `cli: { name: { description, request, args } }` in [definePlugin](names.md#name-defineplugin) | [the command's own request](decisions.md#d6) | plugin commands get a host | changes |
| plugins > bench | [run.start](names.md#name-run-start) | [instance, workflow, key, text -> RunView](requests.ts#L16), bench stores association | bench.json associates a case and arm | same |
| plugins > tune | [run.start](names.md#name-run-start) | [instance, workflow, key, text -> RunView](requests.ts#L16), tune stores association | variant.json identifies the variant | same |

### Studio as a plugin

Studio could serve its browser app on its own port and call the engine as an ordinary plugin (inferred). The browser would still use Studio for sign-in, pages and live updates.

| Data or action | Studio today | Target boundary (inferred) |
| --- | --- | --- |
| Runs and actions | The browser calls Studio's HTTP [Actions](names.md#name-actions). Its server builds `runs` and `run` from local records, labels, traces and checks. It serves results, verdicts and stored logs. Page buttons call `say` or `label`. | Studio keeps the browser calls, reads run data from the engine and sends writes with the visitor’s identity. |
| Startup | Studio loads instance settings and plugins. Its launcher can also prepare a repository and create an instance. | The engine serves configured instances. The setup command prepares the repository. |
| Graph and links | Studio loads workflows, checks, agent text and validation errors from graph files. Link lookup searches stored trace entries across instances. | Studio requests graph source, problems and link matches for the selected instances. |
| Results, Bench and plugin pages | Results reads stored runs. Bench also reads set and case files, labels and prices. A local page callback reads runs, checks, traces and tracker events. | Each owner supplies a snapshot. A plugin page returns fixed views. Studio needs its own server and React routes to serve the whole app. |
| Live updates | Studio watches graph, instance, run and page files. It tells browsers when to refresh. | Studio streams changes and refreshes missed data after reconnect. |

**Today.** In `studio/dev.ts:1`, the CLI launches Studio separately. Studio opens its own disk-backed instance host. The engine loop can run headlessly with `--detach`. Studio runs in the foreground. Plugins can already call [instances.read](names.md#name-instances-read), [run.list](names.md#name-run-list), [run.read](names.md#name-run-read) and [call.list](names.md#name-call-list). They cover only part of what the HTTP Actions serve.

**Target.** A first slice keeps the browser's `run` Action and fetch one record with its traces and checks through a typed request (inferred).

An engine-managed Studio could use the existing process or container transport and its streaming replies (inferred). It still needs a published port, packaged assets and a way to carry visitor permissions. Starting Studio independently as a [daemon](names.md#name-daemon) would also require engine discovery, credentials and reconnect after restart (inferred). The [later Studio wave](plan.md#wave-8-studio-as-a-plugin) covers both launch options.

<!-- code: src/actions.ts src/requests.ts src/serve.ts src/page.ts studio/fixtures.ts studio/served.ts studio/plugins.ts studio/dev.ts bin/run.ts bench/runs.ts -->

### Workflows

| Today (map primitive)                     | Target seam    | Signature                                                         | Status  |
| ----------------------------------------- | -------------- | ----------------------------------------------------------------- | ------- |
| workflows > definition (compiled steps and transitions) | [Workflow](names.md#name-type-workflow) | [name, steps, checks, endChecks?](types.ts#L50) | changes |
| runs > steps (agent, command or human wait) | [Workflow.steps](names.md#name-type-workflow-steps) | [step name -> does, needs?, checks?, tries?, back?](types.ts#L52) | changes |
| runs > steps > attempt (one try at a step) | [RunView.tries](names.md#name-type-runview-tries) | [run -> step, tries, rounds](types.ts#L78) | same |
| runs > steps > checks (script or judge output) | [CheckResult](names.md#name-type-checkresult) | [check -> passed, failed or skipped with reason](types.ts#L43) | changes |
| runs > input (answer a waiting step) | [run.tell](names.md#name-run-tell) | [change, text -> RunView](requests.ts#L17) | changes |

## Types

| Type                | Owner and meaning                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| [Workflow](names.md#name-type-workflow) | Graph input. A step is one entry in its steps record. An attempt is one try at a step. |
| [RunView](names.md#name-type-runview) | Engine projection of a saved run. Saved operation recovery stays private; the current check-name array is an incomplete sketch ([D9](decisions.md#d9)). |
| [CheckResult](names.md#name-type-checkresult) | A check passes, fails with text or skips with a reason. History and notices share its schema. |
| [PluginRequest](names.md#name-type-pluginrequest) | An Effect RPC declares its tag, input, reply and failure. A streaming RPC declares the chunk type. |
| [RequestContext](names.md#name-type-requestcontext) | Caller identity, settings, files, environment, session, cancellation and typed calls. |
| [Refused](names.md#name-type-refused) | Checked failure with a reason and an optional busy flag. |

<a id="ownership-and-replay"></a>

## Request ownership

| Status | Topic | Target behavior |
| --- | --- | --- |
| Decided ([D5](decisions.md#d5)) | Registration | The engine loads one handler per request name. It rejects a duplicate even if nobody calls the request. Before a call, it checks permissions, the handler and the schema. Named page and CLI requests include their plugin name. |
| Decided ([D5](decisions.md#d5)) | Multiple sources | One discovery plugin combines sources and reports the earliest time any source needs attention. |
| Open mechanism ([D8](decisions.md#d8), [C1](decisions.md#c1)) | Permission to start work | Check before each chargeable session and interrupt live breaches into a saved wait. The vote is A: engine watches returned limits, B: admission reasons and plugin interrupts, or C: no-result hooks and plugin commands. A cleared policy wait keeps its step, feedback and retry counts; every policy checks again before resuming. |
| Decided ([D12](decisions.md#d12)) | Plugin metadata | The engine stores generic run state. Bench and Tune are plugins and choose their own metadata formats and storage. Private [files.dir](names.md#name-files-dir) is available; files beside a run are an implementation choice. |
| Decided ([D13](decisions.md#d13)) | Model rejection | Save a clear failure through normal engine state. GitHub publishes its safe reason in a comment and persistent issue and pull-request status. No login probing or automatic recovery protocol. |
| Decided ([D14](decisions.md#d14)) | File delivery | Runner files and receiver copies follow their owners' retention policies. The engine releases temporary transfer bytes after receipt or abandonment; trace metadata remains separate. Existing archives stay ([D55](decisions.md#d55)). |
| Decided ([D3](decisions.md#d3)) | Reply thread | The tracker saves each thread in its own files and passes the thread IDs to the agent. When a step ends or the run stops, it posts the agent's replies and a short note of its own in every thread the agent skipped. |

## Recovery

| Status | Topic | Target behavior |
| --- | --- | --- |
| Decided ([D1](decisions.md#d1)) | Repeated start | After a lost reply, the source sends the same key and input. It gets the same run. Different input with that key fails. |
| Decided ([U7](unsures.md#execution-and-storage)) | Workspace | The original runner handles commands, file access and close. A reader resumes output after its last saved position and receives one exit. Close uses a fresh cleanup signal after success, failure or cancellation. |
| Decided ([D9](decisions.md#d9)) | Recovery after acceptance | Plugins choose external policy and save their handoff. The engine durably accepts input and work identity before effects or acknowledgement, then checkpoints progress and applied transitions. After a crash it resumes or safely retries that work. A checks-only request never becomes another agent attempt. |
| Decided, verification pending ([D10](decisions.md#d10)) | Workspace without Git | The engine owns workspace lifecycle and execution. Plugins prepare and preserve their own inputs, outputs and version state. Plain files, Git and another VCS must prove recovery through the runner seams. |
| Decided ([D18](decisions.md#d18)) | Workflow version | Save the starting definition and its hash while a run needs them. Recovery uses that definition. Workflow edits require a full process restart; no hot reload. A manual restart can deliberately adopt a new version. |
| Decided ([D21](decisions.md#d21)) | Budgets across runs | A plugin aggregates timestamped usage in daily or weekly windows, keeps its cursor and totals, and checks admission. Live enforcement follows the still-open D8 mechanism; replayable usage observation remains to build. |

<a id="read-the-examples"></a>

## Examples

In the [plugin examples](examples.ts), GitHub records a counted skip when the sender is untrusted. The limits plugin checks admission. The Docker plugin handles six workspace, process and file requests. The access plugin checks a token. The counts plugin returns the same count to a tool, a page and a CLI command.

The [repair workflow](workflow.ts) runs the builder and tests, then waits for a person. The answer becomes input for the writer. A judge and final tests check the result. A failed check can consume a second try.

<a id="design-baseline"></a>

## Plugin types

The [SDK](#sdk) exposes checked requests and replies for commands, pages, sign-in and runners. Registration supplies the settings and handler context types. The [step contract](steps.md) shows the plugin-step option in D53 (inferred).

<a id="design-questions"></a>

## Needs your pick

These are the decisions still open. Each line asks one question and gives my recommendation. The [decision page](decisions.md) has the situation, today's code and an example for each. Everything else on that page is decided.

- [D56](decisions.md#d56) How does a plugin pair each request with its function? A. a `setup` function that calls `handle` once per request / B. one list of `handle(request, fn)` pairs / C. functions keyed by request name. I recommend B.
- [D44](decisions.md#d44) How does a workflow run two reviews side by side? A. keep today's rule (same `needs`) / B. also add `reads` to pick which reports a step sees. I recommend A.
- [D46](decisions.md#d46) What is the request that sends a person's text to a run called? A. `run.answer` / B. `run.input` / C. keep `run.tell`. I recommend A.
- [D47](decisions.md#d47) Which names change? Mark only the rows of the word table you disagree with. Unmarked rows take the recommended name.
- [D48](decisions.md#d48) Someone comments after the work is done. A. the original run answers / B. a new run answers / C. nobody. I recommend A.
- [D53](decisions.md#d53) Can a plugin add a new kind of workflow step? A. no, three kinds only / B. yes. I recommend B.
- [D8 and C1](decisions.md#d8) How do limits check, interrupt and resume a run? A. returned limits and engine watches / B. admission reasons and plugin interrupts / C. no-result hooks and plugin commands. I recommend B.
