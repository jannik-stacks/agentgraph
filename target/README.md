# Engine types and seams

Design baseline: `ff52b895`. A source starts a workflow with an instance, workflow name, stable key and text. The engine is the sole writer of the run. The source keeps its delivery cursor and reply destination.

[Types](types.ts) describe the public shapes. [Requests](requests.ts) define their payloads, successes, errors and streams. [Examples](examples.ts) and a [workflow](workflow.ts) type-check against those declarations with `NODE_OPTIONS= command npx tsc -p target --noEmit`.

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
