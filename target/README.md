# Engine types and seams

From this worktree, start the dev docs and open [the review index](http://127.0.0.1:5197/docs/target-README). For environment overrides, set `AGI_HOST` or `AGI_PORT` when you omit the matching flag.

```sh
NODE_OPTIONS= command node studio/dev.ts --host 127.0.0.1 --port 5197 --auth none --data ~/agentgraph-work/session-notes/engine-domain-audit/studio-target-data
```

The design starts at `ff52b895`. Any plugin can call the engine action [run.start](names.md#name-run-start) with an instance, workflow name, stable key and text. The plugin decides when and why to start. In the target, the engine is the sole writer of the run. The source keeps its delivery cursor and reply destination.

[Types](types.ts) describe the public shapes. [Requests](requests.ts) define their payloads, successes, errors and streams. [Examples](examples.ts) and a [workflow](workflow.ts) type-check against those declarations with `NODE_OPTIONS= command npx tsc -p target --noEmit`.

## How to review

Start with [features](features.md) to find what the engine does today. Read [rulings](rulings.md) to challenge a boundary, [open questions](unsures.md) to see what would settle it, and the [migration plan](plan.md) to see which tasks each pick blocks.

Read the system hierarchy below, then read the [decisions](decisions.md). Look up any request, hook, type or field in the [names reference](names.md). Each entry identifies who uses the name, shows its shape and points to the current implementation.

## System hierarchy

```text
Engine core
  Run state, store, lock
  Requests and hooks
    Plugin registration, commands, lifecycle
    Plugin kinds
      Tracker and git
      Runner and sandbox
      Harness and credentials
      Checks
      Pages and CLI
      Bench and tune
  Workflows
    Graph, steps, attempts, checks, human answers
```

Open the [primitives map](../primitives/primitives.json) with the global Claude skill `primitives-map`. From the repo root, run `NODE_OPTIONS= command node ~/.claude/skills/primitives-map/viewer/vite.config.ts . --port 5199`. Choose a target label to find the corresponding owners and their files. Status compares the named boundary at the stack tip with the target. "New" rows name the closest current primitive in the Today column and a fileless target primitive in parentheses. For a removed boundary, the link shows what takes its place. Private plugin operations stay behind their owner's boundary.

The core table compares storage responsibilities. The public run projection and the admission payload both change shape, as their name entries show.

Signatures below abbreviate schema fields. `run` is an instance and run ID. `change` adds a durable key. `reason` adds why. Unary calls return promises. Stream calls yield chunks in order.

A plugin or operator sends text to the engine with `run.tell`. The engine handles it as `answer`. At a human wait, the text answers the step. If the run is busy with an agent or plugin, the engine refuses with `busy`. For an ended run that can take an answer, the engine queues the call, sets `pendingCalls` and reopens the run to handle it. If no step can answer, the engine refuses. A harness sees the text only as input to the next agent step. See the [input request name](decisions.md#d46-input-request-name). <!-- code: src/engine.ts src/run/instruction.ts src/run/sync.ts -->

### Engine core

| Today (map primitive)         | Target seam     | Signature                                                        | Status  |
| ----------------------------- | --------------- | ---------------------------------------------------------------- | ------- |
| run states: checkpoint fields | [RunRecord.state](names.md#name-type-runrecord-state) | [run -> running, waiting, parked, done or stopped](types.ts#L68) | changes |
| run store: engine-owned files | [RunView](names.md#name-type-runview) | [RunRecord -> RunView](types.ts#L89) | same |
| [run lock](names.md#name-run-lock): one writer | [session.checked](names.md#name-session-checked) | [run, usage -> wait?, maximum?](requests.ts#L42) under the lock | same |

### Requests and hooks

| Today (map primitive)                                                   | Target seam                                     | Signature                                                                       | Status  |
| ----------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------- | ------- |
| plugin system: handles, hooks and provider routing | [definePlugin](names.md#name-defineplugin) / [setup](names.md#name-setup) | [handle(request, implementation) -> void](types.ts#L32), unique tag at load | changes |
| what a plugin can add: requests | [RequestContext.call](names.md#name-type-requestcontext-call) | [RPC, payload -> typed reply](types.ts#L17), including streams | changes |
| what a plugin can add: keys | [definePlugin.settings](names.md#name-defineplugin-settings) | [locations, schema -> resolved settings](types.ts#L30) | changes |
| what a plugin can add: tools ([tool.call](names.md#name-tool-call) bridge) | [definePlugin.tools](names.md#name-defineplugin-tools) | [tool name -> description, RPC](types.ts#L40) | changes |
| starting runs: a plugin calls the engine | [run.start](names.md#name-run-start) | [instance, workflow, key, text -> RunView](requests.ts#L16) | changes |
| event delivery: comment or run input | [run.tell](names.md#name-run-tell) | [change, text -> RunView](requests.ts#L17) | changes |
| step driver: pass or back | [run.move](names.md#name-run-move) | [reason, move -> RunView](requests.ts#L18) | changes |
| step driver: stop the workflow | [run.stop](names.md#name-run-stop) | [reason -> RunView](requests.ts#L19) | changes |
| step execution: interrupt the attempt | [session.end](names.md#name-session-end) | [reason -> RunView](requests.ts#L20) | changes |
| starting runs: resume | [run.resume](names.md#name-run-resume) | [change -> RunView](requests.ts#L21) | changes |
| starting runs: restart at a step | [run.restart](names.md#name-run-restart) | [change, step? -> RunView](requests.ts#L22) | changes |
| starting runs: separate archive operations | [run.archive](names.md#name-run-archive) | [change, archived -> RunView](requests.ts#L23) | changes |
| archive reversal: [run.unarchive](names.md#name-run-unarchive) | fold into [run.archive](names.md#name-run-archive) | [change, archived=false -> RunView](requests.ts#L23) | removed |
| engine: wrapped run and optional instance | [run.read](names.md#name-run-read) | [run -> RunView](requests.ts#L25) | changes |
| engine: run query filters | [run.list](names.md#name-run-list) | [instance -> RunView array](requests.ts#L26) | changes |
| run store (run history request): stored checks and trace | [run.history](names.md#name-run-history) | [run -> checks, trace](requests.ts#L27) | new |
| traces: several write shapes | [trace.write](names.md#name-trace-write) | [change, data -> void](requests.ts#L32) | changes |
| run scheduler: per-plugin discovery | [instances.changed](names.md#name-instances-changed) | [instance -> due?](requests.ts#L36), one discovery owner | changes |
| what a plugin can add: hooks | [status.changed](names.md#name-status-changed) | [run view, key -> void](requests.ts#L40), one observer | changes |
| run checks (check result notice): saved check entries | [result.changed](names.md#name-result-changed) | [run view, key, entry -> void](requests.ts#L41) | new |
| limits plugin: engine combines session hook replies | [session.checked](names.md#name-session-checked) | [run view, usage -> wait?, maximum?](requests.ts#L42), plugin combines policies | changes |
| draft collection: [drafts.freeze](names.md#name-drafts-freeze) | [keep draft settlement inside its owner](names.md#name-drafts-freeze) | [RPC, payload -> reply](types.ts#L17) | removed |
| instance sweep: [instances.read](names.md#name-instances-read), [runs.restore](names.md#name-runs-restore) | [discover per instance and recover in the engine](names.md#name-instances-changed) | [instance -> due?](requests.ts#L36) | removed |

### Plugin kinds

| Today (map primitive)                                                                                                                         | Target seam                                                | Signature                                                                             | Status  |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------- |
| GitHub tracker: chooses which issue events start work | [instances.changed](names.md#name-instances-changed) / [run.start](names.md#name-run-start) | [instance, workflow, key, text -> RunView](requests.ts#L16) | changes |
| reply targets: tracker files identify the thread | [status.changed](names.md#name-status-changed) | [run view, key -> void](requests.ts#L40), resolve placement in tracker | same |
| call routing: [call.place](names.md#name-call-place), [call.list](names.md#name-call-list), [subject.start](names.md#name-subject-start) | interpret at source and send [run.tell](names.md#name-run-tell) or [run.start](names.md#name-run-start) | [change, text -> RunView](requests.ts#L17) | removed |
| tracker requests: [subjects.events](names.md#name-subjects-events), [subjects.find](names.md#name-subjects-find), [subject.read](names.md#name-subject-read), [subject.context](names.md#name-subject-context), [subject.view](names.md#name-subject-view), [tracker.read](names.md#name-tracker-read) | [move lookup inside tracker](names.md#name-subject-read) | [instance -> due?](requests.ts#L36) | removed |
| tracker writes: [subject.say](names.md#name-subject-say), [subject.write](names.md#name-subject-write), [subject.settle](names.md#name-subject-settle), [subject.close](names.md#name-subject-close) | [apply in tracker](names.md#name-subject-write) | [run view, key -> void](requests.ts#L40) | removed |
| pull requests: [pull.read](names.md#name-pull-read), [pull.review](names.md#name-pull-review), [pull.merge](names.md#name-pull-merge), [pull.export](names.md#name-pull-export) | [keep review and merge inside the tracker](names.md#name-pull-merge) | [RPC, payload -> reply](types.ts#L17) | same |
| board plugin: [github.setField](names.md#name-github-setfield) | [observe a saved run](names.md#name-status-changed) | [run view, key -> void](requests.ts#L40) | changes |
| issue status: [subject.status](names.md#name-subject-status), [subject.setHeader](names.md#name-subject-setheader), [subject.setStatus](names.md#name-subject-setstatus) | [publish from the observer](names.md#name-status-changed) | [run view, key -> void](requests.ts#L40) | changes |
| github tracker: [checkout.token](names.md#name-checkout-token), [tracker.notes](names.md#name-tracker-notes), [subject.findWrite](names.md#name-subject-findwrite) | [keep credentials, notes and write receipts in the provider](names.md#name-credential-read) | [reference -> redacted secret](requests.ts#L88) | changes |
| git plugin: [checkout.base](names.md#name-checkout-base) and saved versions | [git-owned requests](names.md#name-git-owned-requests) | [RPC, payload -> reply](types.ts#L17), workspace carries a directory | changes |
| what a plugin can add: runners | [workspace.open](names.md#name-workspace-open) | [run, image?, readonly -> dir](requests.ts#L71) | changes |
| sandbox: close the checkout | [workspace.close](names.md#name-workspace-close) | [dir -> void](requests.ts#L76), through opener | changes |
| sandbox: run a command | [command.run](names.md#name-command-run) | [command -> stream of offset and line or exit](requests.ts#L77) | changes |
| live watching (command replay): live session output | [command.replay](names.md#name-command-replay) | [dir, session, after -> chunk stream](requests.ts#L78) | new |
| sandbox (workspace file transfer): checkout operations | [file.read](names.md#name-file-read) | [dir, path -> base64](requests.ts#L84) | new |
| sandbox (workspace file transfer): checkout operations | [file.write](names.md#name-file-write) | [dir, path, base64 -> void](requests.ts#L85) | new |
| harness interface: command and environment | [session.prepare](names.md#name-session-prepare) | [run view, session, input, output -> argv, env, credentials](requests.ts#L120) | changes |
| harness interface: parse output | [session.finish](names.md#name-session-finish) | [run view, session, exit, output -> result, question or rejection](requests.ts#L125) | changes |
| shared runner plugin: credential lookup | [credential.read](names.md#name-credential-read) | [reference -> redacted secret](requests.ts#L88) | changes |
| auth choices: Studio sign-in | [login.check](names.md#name-login-check) | [url, headers, form? -> user, login or refusal](requests.ts#L93) | changes |
| run checks (checks-only request): internal base-change follow-up | [run.check](names.md#name-run-check) | [change, checks -> RunView](requests.ts#L24), persist continuation | new |
| what a plugin can add: pages | [OWNER.page.read](names.md#name-type-owner-page-read) | [instance -> views](requests.ts#L98) | changes |
| command line: plugin commands get a host | [OWNER.cli.run](names.md#name-type-owner-cli-run) | [instance, command, args, flags -> exit, text](requests.ts#L112) | changes |
| bench runs: bench.json associates a case and arm | [run.start](names.md#name-run-start) | [instance, workflow, key, text -> RunView](requests.ts#L16), bench stores association | same |
| tune runs: variant.json identifies the variant | [run.start](names.md#name-run-start) | [instance, workflow, key, text -> RunView](requests.ts#L16), tune stores association | same |

### Workflows

| Today (map primitive)                     | Target seam    | Signature                                                         | Status  |
| ----------------------------------------- | -------------- | ----------------------------------------------------------------- | ------- |
| workflows: compiled steps and transitions | [Workflow](names.md#name-type-workflow) | [name, steps, checks, endChecks?](types.ts#L50) | changes |
| steps: agent, command or human wait | [Workflow.steps](names.md#name-type-workflow-steps) | [step name -> does, needs?, checks?, tries?, back?](types.ts#L52) | changes |
| attempts: one try at a step | [RunView.tries](names.md#name-type-runview-tries) | [run -> step, tries, rounds](types.ts#L78) | same |
| checks: script or judge output | [CheckResult](names.md#name-type-checkresult) | [check -> passed, failed or skipped with reason](types.ts#L43) | changes |
| event delivery: answer a waiting step | [run.tell](names.md#name-run-tell) | [change, text -> RunView](requests.ts#L17) | changes |

## Types

| Type                | Owner and meaning                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| [Workflow](names.md#name-type-workflow) | Graph input. A step is one entry in its steps record. An attempt is one try at a step. |
| [RunView](names.md#name-type-runview) | Engine projection of a saved run. The checks-only continuation stays private. |
| [CheckResult](names.md#name-type-checkresult) | A check passes, fails with text or skips with a reason. History and notices share its schema. |
| [PluginRequest](names.md#name-type-pluginrequest) | An Effect RPC declares its tag, input, reply and failure. A streaming RPC declares the chunk type. |
| [RequestContext](names.md#name-type-requestcontext) | Caller identity, settings, files, environment, session, cancellation and typed calls. |
| [Refused](names.md#name-type-refused) | Checked failure with a reason and an optional busy flag. |

## Ownership and replay

- **Registration (D5).** Load one handler per request tag across the configuration, including engine commands and lifecycle hooks. Reject duplicates at load even for unused tags. Check grants, required handlers and schema digests before invocation. When discovery needs two sources or admission needs two policies, one plugin calls both and returns one answer. A discovery owner returns the earliest due time. An admission owner combines reasons and takes the tightest ceiling per measure. A named page or CLI includes the plugin name in its request tag.
- **Admission (D8).** A plugin returns a wait reason. The engine saves it and rechecks under the run lock before opening a checkout or starting a session, including an aside. Failure to check blocks admission with a reason. A live breach interrupts the session and triggers a recheck. Once clear, continue the same step with its feedback, tries and rounds. Human answers carry text. Child completion carries a result. <!-- code: src/run/events.ts src/run/steps.ts src/run/sync.ts -->
- **Owner files (D12).** The engine owns start.json, run.json, trace.jsonl, checks.jsonl and run inputs. A caller cannot add metadata to a run. Bench and tune write bench.json and variant.json beside their runs. Plugins keep their state under files.dir and can append evidence with engine.writeTrace. <!-- code: bench/runs.ts tune/runs.ts src/store.ts -->
- **Reply placement (D3).** The tracker saves where to reply and looks up the destination on delivery. The current checkpoint can identify a comment. Its thread placement belongs to the tracker. If placement is missing, refuse the post visibly. A keyed start or answer can be replayed after a crash between the call and its receipt. Reusing the key with different input fails. <!-- code: src/plugins/replies.ts src/plugins/posts.ts src/record.ts -->
- **Execution.** Bind the workspace to its opener for command, replay, file transfer and close. Resume after the last stored output offset and require one terminal exit. Close with a fresh cleanup signal after success, failure or cancellation. The harness interprets login failures. Git owns saved versions, branch selection and publication.
- **Recovery.** Save a checks-only continuation before rerunning checks after a base change. A restart can finish it without another agent attempt. Deliver durable status and check results with a stable key so the observer can checkpoint its own effects.

## Read the examples

The GitHub plugin handles instances.changed. It records a counted skip for an untrusted delivery. The limits plugin owns session.checked. The Docker plugin implements six runner requests. The access plugin verifies a token. The counts plugin exposes the same count request through a tool, a page and a CLI.

The repair workflow runs the builder and tests, waits for a human answer, then runs the writer, judge and final tests. The answer enters through engine.tellRun. A failed check can consume a second try.

## Design baseline

The stack already uses definePlugin for built-ins. The sandbox factory proposed as defineSandbox landed as its scoped runner field. The target registers runner operations through setup(handle). The stack also has tracker-owned reply placement, owner files for experiments and locked admission rechecks. Its session hooks can still return several answers for the engine to combine. D5 moves that composition inside one plugin. <!-- code: src/define.ts src/dispatch.ts src/plugins/runners.ts src/run/events.ts -->

Across the four package entry points, the stack exports 22 distinct named types (aliases, interfaces and classes). The target exports six. Request payloads and replies replace separate CLI, page, auth and runner host types. Plugin authors infer the settings and handler context at registration. Event, issue, move and comment routing stay with the source that understands them.

## Design questions

- Can a saved workspace still close through its original owner after configuration changes?
- How much command output must a remote runner retain between disconnect and close?
- Can the owner settings schema express the most complex existing agent and check keys?
- Do the page view shapes cover time series and accessible labels?
- Can the workflow input express parallel steps and resume checks without spending a try?
