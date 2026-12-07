# Engine types and seams

The design starts at `ff52b895`. A source starts a workflow with an instance, workflow name, stable key and text. In the target, the engine is the sole writer of the run. The source keeps its delivery cursor and reply destination.

[Types](types.ts) describe the public shapes. [Requests](requests.ts) define their payloads, successes, errors and streams. [Examples](examples.ts) and a [workflow](workflow.ts) type-check against those declarations with `NODE_OPTIONS= command npx tsc -p target --noEmit`.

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

Open the [primitives map](../skills/primitives-map/SKILL.md) with `npm run primitives:view`. Choose a target label to find the corresponding owners and their files. Status compares the named boundary at the stack tip with the target. "New" rows name the closest current primitive in the Today column and a fileless target primitive in parentheses. For a removed boundary, the link shows what takes its place. Private plugin operations stay behind their owner's boundary.

Signatures below abbreviate schema fields. `run` is an instance and run ID. `change` adds a durable key. `reason` adds why. Unary calls return promises. Stream calls yield chunks in order.

### Engine core

| Today (map primitive)         | Target seam     | Signature                                                        | Status  |
| ----------------------------- | --------------- | ---------------------------------------------------------------- | ------- |
| run states: checkpoint fields | RunRecord.state | [run -> running, waiting, parked, done or stopped](types.ts#L68) | changes |
| run store: engine-owned files | RunView         | [RunRecord -> RunView](types.ts#L89)                             | same    |
| run lock: one writer          | session.checked | [run, usage -> wait?, maximum?](requests.ts#L42) under the lock  | same    |

### Requests and hooks

| Today (map primitive)                                                   | Target seam                                     | Signature                                                                       | Status  |
| ----------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------- | ------- |
| plugin system: handles, hooks and provider routing                      | definePlugin / setup                            | [handle(request, implementation) -> void](types.ts#L32), unique tag at load     | changes |
| what a plugin can add: requests                                         | RequestContext.call                             | [RPC, payload -> typed reply](types.ts#L17), including streams                  | changes |
| what a plugin can add: keys                                             | definePlugin.settings                           | [locations, schema -> resolved settings](types.ts#L30)                          | changes |
| what a plugin can add: tools (tool.call bridge)                         | definePlugin.tools                              | [tool name -> description, RPC](types.ts#L40)                                   | changes |
| starting runs: issue or folder input                                    | run.start                                       | [instance, workflow, key, text -> RunView](requests.ts#L16)                     | changes |
| event delivery: comment or run input                                    | run.tell                                        | [change, text -> RunView](requests.ts#L17)                                      | changes |
| step driver: pass or back                                               | run.move                                        | [reason, move -> RunView](requests.ts#L18)                                      | changes |
| step driver: stop the workflow                                          | run.stop                                        | [reason -> RunView](requests.ts#L19)                                            | changes |
| step execution: interrupt the attempt                                   | session.end                                     | [reason -> RunView](requests.ts#L20)                                            | changes |
| starting runs: resume                                                   | run.resume                                      | [change -> RunView](requests.ts#L21)                                            | changes |
| starting runs: restart at a step                                        | run.restart                                     | [change, step? -> RunView](requests.ts#L22)                                     | changes |
| starting runs: separate archive operations                              | run.archive                                     | [change, archived -> RunView](requests.ts#L23)                                  | changes |
| archive reversal: [run.unarchive](../src/requests.ts#L267)              | fold into run.archive                           | [change, archived=false -> RunView](requests.ts#L23)                            | removed |
| engine: wrapped run and optional instance                               | run.read                                        | [run -> RunView](requests.ts#L25)                                               | changes |
| engine: run query filters                                               | run.list                                        | [instance -> RunView array](requests.ts#L26)                                    | changes |
| run store (run history request): stored checks and trace                | run.history                                     | [run -> checks, trace](requests.ts#L27)                                         | new     |
| traces: several write shapes                                            | trace.write                                     | [change, data -> void](requests.ts#L32)                                         | changes |
| run scheduler: per-plugin discovery                                     | instances.changed                               | [instance -> due?](requests.ts#L36), one discovery owner                        | changes |
| what a plugin can add: hooks                                            | status.changed                                  | [run view, key -> void](requests.ts#L40), one observer                          | changes |
| run checks (check result notice): saved check entries                   | result.changed                                  | [run view, key, entry -> void](requests.ts#L41)                                 | new     |
| limits plugin: engine combines session hook replies                     | session.checked                                 | [run view, usage -> wait?, maximum?](requests.ts#L42), plugin combines policies | changes |
| draft collection: [drafts.freeze](../src/requests.ts#L133)              | keep draft settlement inside its owner          | [RPC, payload -> reply](types.ts#L17)                                           | removed |
| instance sweep: [instances.read, runs.restore](../src/requests.ts#L235) | discover per instance and recover in the engine | [instance -> due?](requests.ts#L36)                                             | removed |

### Plugin kinds

| Today (map primitive)                                                                                                                         | Target seam                                                | Signature                                                                             | Status  |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------- |
| trackers: engine asks for issues and context                                                                                                  | instances.changed / run.start                              | [instance, workflow, key, text -> RunView](requests.ts#L16)                           | changes |
| reply targets: tracker files identify the thread                                                                                              | status.changed                                             | [run view, key -> void](requests.ts#L40), resolve placement in tracker                | same    |
| call routing: [call.place](../src/plugins/place/requests.ts#L9), call.list, subject.start                                                     | interpret at source and send run.tell or run.start         | [change, text -> RunView](requests.ts#L17)                                            | removed |
| tracker requests: [subjects.events](../src/plugins/requests.ts#L10), subjects.find, subject.read, subject.context, subject.view, tracker.read | move lookup inside tracker                                 | [instance -> due?](requests.ts#L36)                                                   | removed |
| tracker writes: [subject.say](../src/subjects.ts#L168), subject.write, subject.settle, subject.close                                          | apply in tracker                                           | [run view, key -> void](requests.ts#L40)                                              | removed |
| pull requests: pull.read, pull.review, pull.merge, pull.export                                                                                | keep review and merge inside the tracker                   | [RPC, payload -> reply](types.ts#L17)                                                 | same    |
| board plugin: github.setField                                                                                                                 | observe a saved run                                        | [run view, key -> void](requests.ts#L40)                                              | changes |
| issue status: subject.status, subject.setHeader, subject.setStatus                                                                            | publish from the observer                                  | [run view, key -> void](requests.ts#L40)                                              | changes |
| github tracker: checkout.token, tracker.notes, subject.findWrite                                                                              | keep credentials, notes and write receipts in the provider | [reference -> redacted secret](requests.ts#L88)                                       | changes |
| git plugin: checkout.base and saved versions                                                                                                  | git-owned requests                                         | [RPC, payload -> reply](types.ts#L17), workspace carries a directory                  | changes |
| what a plugin can add: runners                                                                                                                | workspace.open                                             | [run, image?, readonly -> dir](requests.ts#L71)                                       | changes |
| sandbox: close the checkout                                                                                                                   | workspace.close                                            | [dir -> void](requests.ts#L76), through opener                                        | changes |
| sandbox: run a command                                                                                                                        | command.run                                                | [command -> stream of offset and line or exit](requests.ts#L77)                       | changes |
| live watching (command replay): live session output                                                                                           | command.replay                                             | [dir, session, after -> chunk stream](requests.ts#L78)                                | new     |
| sandbox (workspace file transfer): checkout operations                                                                                        | file.read                                                  | [dir, path -> base64](requests.ts#L84)                                                | new     |
| sandbox (workspace file transfer): checkout operations                                                                                        | file.write                                                 | [dir, path, base64 -> void](requests.ts#L85)                                          | new     |
| harness interface: command and environment                                                                                                    | session.prepare                                            | [run view, session, input, output -> argv, env, credentials](requests.ts#L120)        | changes |
| harness interface: parse output                                                                                                               | session.finish                                             | [run view, session, exit, output -> result, question or rejection](requests.ts#L125)  | changes |
| shared runner plugin: credential lookup                                                                                                       | credential.read                                            | [reference -> redacted secret](requests.ts#L88)                                       | changes |
| auth choices: Studio sign-in                                                                                                                  | login.check                                                | [url, headers, form? -> user, login or refusal](requests.ts#L93)                      | changes |
| run checks (checks-only request): internal base-change follow-up                                                                              | run.check                                                  | [change, checks -> RunView](requests.ts#L24), persist continuation                    | new     |
| what a plugin can add: pages                                                                                                                  | OWNER.page.read                                            | [instance -> views](requests.ts#L98)                                                  | changes |
| command line: plugin commands get a host                                                                                                      | OWNER.cli.run                                              | [instance, command, args, flags -> exit, text](requests.ts#L112)                      | changes |
| bench runs: bench.json associates a case and arm                                                                                              | run.start                                                  | [instance, workflow, key, text -> RunView](requests.ts#L16), bench stores association | same    |
| tune runs: variant.json identifies the variant                                                                                                | run.start                                                  | [instance, workflow, key, text -> RunView](requests.ts#L16), tune stores association  | same    |

### Workflows

| Today (map primitive)                     | Target seam    | Signature                                                         | Status  |
| ----------------------------------------- | -------------- | ----------------------------------------------------------------- | ------- |
| workflows: compiled steps and transitions | Workflow       | [name, steps, checks, endChecks?](types.ts#L50)                   | changes |
| steps: agent, command or human wait       | Workflow.steps | [step name -> does, needs?, checks?, tries?, back?](types.ts#L52) | changes |
| attempts: one try at a step               | RunView.tries  | [run -> step, tries, rounds](types.ts#L78)                        | same    |
| checks: script or judge output            | CheckResult    | [check -> passed, failed or skipped with reason](types.ts#L43)    | changes |
| event delivery: answer a waiting step     | run.tell       | [change, text -> RunView](requests.ts#L17)                        | changes |

## Types

| Type                | Owner and meaning                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `Workflow`          | Graph input. A step is one entry in its steps record. An attempt is one try at a step.             |
| `RunView`           | Engine projection of a saved run. The checks-only continuation stays private.                      |
| `CheckResult`       | A check passes, fails with text or skips with a reason. History and notices share its schema.      |
| `PluginRequest`     | An Effect RPC declares its tag, input, reply and failure. A streaming RPC declares the chunk type. |
| `RequestContext<S>` | Caller identity, settings, files, environment, session, cancellation and typed calls.              |
| `Refused`           | Checked failure with a reason and an optional busy flag.                                           |

## Ownership and replay

- **Registration (D5).** Load one handler per request tag across the configuration, including engine commands and lifecycle hooks. Reject duplicates at load even for unused tags. Check grants, required handlers and schema digests before invocation. When discovery needs two sources or admission needs two policies, one plugin calls both and returns one answer. A discovery owner returns the earliest due time. An admission owner combines reasons and takes the tightest ceiling per measure. A named page or CLI includes the plugin name in its request tag.
- **Admission (D8).** A plugin returns a wait reason. The engine saves it and rechecks under the run lock before opening a checkout or starting a session, including an aside. Failure to check blocks admission with a reason. A live breach interrupts the session and triggers a recheck. Once clear, continue the same step with its feedback, tries and rounds. Human answers carry text. Child completion carries a result. <!-- code: src/run/events.ts src/run/steps.ts src/run/sync.ts -->
- **Owner files (D12).** The engine owns start.json, run.json, trace.jsonl, checks.jsonl and run inputs. A caller cannot add metadata to a run. Bench and tune write bench.json and variant.json beside their runs. Plugins keep their state under files.dir and can append evidence with engine.writeTrace. <!-- code: bench/runs.ts tune/runs.ts src/store.ts -->
- **Reply placement (D3).** The tracker saves where to reply and looks up the destination on delivery. The current checkpoint can identify a comment. Its thread placement belongs to the tracker. If placement is missing, refuse the post visibly. A keyed start or answer can be replayed after a crash between the call and its receipt. Reusing the key with different input fails. <!-- code: src/plugins/replies.ts src/plugins/posts.ts src/record.ts -->
- **Execution.** Bind the workspace to its opener for command, replay, file transfer and close. Resume after the last stored output offset and require one terminal exit. Close with a fresh cleanup signal after success, failure or cancellation. The harness interprets login failures. Git owns saved versions, branch selection and publication. A folder run only needs a directory.
- **Recovery.** Save a checks-only continuation before rerunning checks after a base change. A restart can finish it without another agent attempt. Deliver durable status and check results with a stable key so the observer can checkpoint its own effects.

## Read the examples

The folder and GitHub plugins are alternative owners of instances.changed. The folder uses immutable filenames as start keys. GitHub records a counted skip for an untrusted delivery. To enable both sources, put both reads behind one handler. The limits plugin owns session.checked. The Docker plugin implements six runner requests. The access plugin verifies a token. The counts plugin exposes the same count request through a tool, a page and a CLI.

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
