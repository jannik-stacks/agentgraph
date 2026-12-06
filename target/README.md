# Engine types and seams

The engine can start a workflow with an instance, a workflow name, a key and some text. The same workflow can take input from a folder, a GitHub delivery or a CLI. The engine is the sole writer of the run. Each source records how to find its input again and where to send a reply.

Review the declarations in [types.ts](types.ts) and the wire contracts in [requests.ts](requests.ts). These files describe a proposed API against the dependencies at `4b3fb7cb`. They can be checked with `NODE_OPTIONS= command npx tsc -p target --noEmit`. The plugin constructor and external services are declarations. The six [plugins](examples.ts) and the [workflow](workflow.ts) are checked callers.

## Types

| Public name | What it is |
| --- | --- |
| `Workflow` | A graph of named steps and the checks that can run on their output. |
| `RunView` | The readable fields of the engine’s saved run, projected from its record schema. |
| `CheckResult` | The recorded pass, failure or explained skip of one check. |
| `PluginRequest` | An Effect RPC value whose tag and schemas describe a call, including any stream of replies. |
| `RequestContext<S>` | The settings, files, identity, cancellation signal and typed call available during one handler invocation. |
| `Refused` | A checked refusal with a reason and an optional indication that the run is busy. |

A step is a member of `Workflow['steps']`. An attempt is a try at that step. A session is one invocation of a harness in the attempt. A workspace is the directory returned by `runner.open`. These shapes already have owners. A plugin that handles a request gets both argument types by inference. A service adapter can name the same input with `Rpc.Payload<typeof runner.exec>`.

The private `Reply<R>` selects a promise or an async iterable from the RPC. The private `State` schema describes the current position of a run. The private `RunRecord` schema shows the projection boundary and one saved continuation. The engine can add private recovery fields without exposing them. `CheckResult` and `RunView` each export their schema and its derived type under one name.

## Plugin declaration

This is the count plugin from [examples.ts](examples.ts). The numbered notes cover every option.

```ts
export const counts = definePlugin({
  name: 'counts',
  settings: { at: ['instance'], schema: Schema.Struct({ label: Schema.String }) },
  env: [],
  page: { title: 'Run count', watch: ['status.changed'] },
  cli: { count: { what: 'Count runs', args: '', flags: [] } },
  tools: { count: { description: 'Count runs in this instance', request: countRuns } },
  setup(handle) {
    handle(countRuns, async (input, { call }) => (await call(engine.listRuns, input)).length);
    handle(readPage, async (input, { call, settings }) => ({
      views: [{ text: `${settings.label}: ${await call(countRuns, input)}` }],
    }));
    handle(runCli, async ({ instance, command }, { call }) => {
      if (command !== 'count') throw new Refused({ reason: `Unknown command ${command}` });
      return { exit: 0, text: String(await call(countRuns, { instance })) };
    });
  },
});
```

1. **name** identifies the plugin and its private directory. The loader rejects a duplicate name.
2. **settings** registers a schema under that name at the listed locations. The engine resolves the applicable values before calling the handler. Unknown keys and invalid values fail loading.
3. **env** lists the environment names to grant. Counts needs none. Granted values arrive redacted.
4. **page** gives Studio a title and the notices that invalidate a read. Studio sends `readPage` to this plugin.
5. **cli** supplies help and argument metadata. The CLI checks the command and flags before it sends `runCli` to the owner.
6. **tools** publishes the input schema of an imported request to a session under a tool name. Operator grants limit which tools reach the session.
7. **setup** runs once at load. Each `handle(request, function)` registers a schema and its implementation together. Loading validates the whole table before starting any instance. A Docker runner uses this same option.

### Six examples

| Plugin in [examples.ts](examples.ts) | Behavior to review |
| --- | --- |
| `folder` | Scans an inbox of immutable Markdown submissions. The filename is the start key. A repeat reuses the run. Editing a submitted file under the same name produces a visible key conflict. |
| `github` | Reads its durable delivery queue. The adapter verifies the source, classifies starts and answers, and looks up the run for an existing thread. The handler records the run and thread in the same commit that acknowledges the delivery. An untrusted delivery gets a counted skip. |
| `docker` | Gives a container service the six workspace, command and transfer handlers. The service streams output, retains the command log and releases resources on close. Its interface is derived from the same requests a local runner implements. |
| `auth` | Verifies the presented token and returns a user or a reason for refusal. The verifier belongs to the provider. |
| `limits` | Reads the resolved spend cap. Once usage reaches it, the handler returns a wait reason. Below the cap it supplies the live ceiling. |
| `counts` | Publishes a page, a CLI command and a tool. All three use the same count request. Another plugin can import it and call it directly. |

## Calls across the boundary

The following names refer to the RPC values in [requests.ts](requests.ts). Each value defines the input, success, error and streaming mode used on both sides. Local and served callers use the same contract.

| Caller → receiver | Request | Responsibility at the seam |
| --- | --- | --- |
| Operator → loader → plugin | `definePlugin`, then `setup(handle)` at load | The operator selects an auth provider, a runner and a harness per instance. The loader validates grants, schema digests, exposed names and required handler groups. The plugin supplies implementations. |
| Engine → each discovery plugin | `notices.sync` | The engine announces each configured instance, including idle ones, and schedules the earliest returned due time. Plugins can poll, drain a webhook queue or keep their own cursor. |
| Tracker or CLI → engine | `engine.startRun` | The caller supplies immutable input and a stable key. The engine locks, saves the start and returns the same run on replay. The key is scoped to caller and instance. Reusing it with different input fails. |
| Tracker, CLI or parent controller → engine | `tellRun`, `moveRun`, `stopRun`, `endSession`, `restartRun`, `resumeRun`, `archiveRun` on `engine` | The caller interprets the person’s intent and supplies a durable key. The engine checks authority, the lock and the current state. It writes the transition or returns a reason. Ending a session interrupts the attempt. Stopping a run ends the workflow. |
| Git or other policy plugin → engine | `engine.checkRun` | The plugin identifies checks to repeat after an external change. The engine saves the checks-only continuation before executing it. Replay spends no agent try. |
| Plugin, page or CLI → engine | `engine.readRun`, `listRuns`, `readHistory`, `writeTrace` | The engine scopes the read to the instance. It appends evidence under the caller’s identity. Plugins read status, checks and traces without writing the run files. |
| Engine → each observer | `notices.changed`, `notices.result` | After a durable change the engine delivers the run or check entry with a stable delivery key. Each plugin checkpoints its own delivery. A tracker posts using its own run-to-thread file. If the destination vanished it records a visible refusal. |
| Engine → each admission plugin | `notices.checked` | Before checkout or session work, including asides, the engine checks under the lock. Every reason is shown. A handler failure also blocks the run with a reason. The strictest live maximum per measure wins. On a live breach the engine interrupts and rechecks. Stop remains available. |
| Engine → harness | `harness.prepare`, `harness.finish` | The harness chooses arguments and credential references, then interprets its output. It can report a result, a question or a credential rejection. After rejection the engine returns to admission for the same step. The provider probes readiness and returns a wait reason through `notices.checked` until login works. The engine owns session identity, accounting and cancellation. |
| Engine → selected runner | `runner.open`, `runner.close` | A run scope acquires a directory. The runner owns setup, caches, container and mounted files. On success, failure or cancellation the engine closes through the acquiring provider with a fresh cleanup signal. An interrupted close is retried. |
| Engine → same runner | `runner.exec`, `runner.replay` | The engine sets grants and timeout. The runner emits ordered offsets and one terminal exit with usage. It retains output until acknowledged by close. The engine persists the last consumed offset and requests its successor after disconnect. Cancellation terminates the owned process. |
| Engine → same runner | `runner.read`, `runner.write` | The runner resolves a relative path under the acquired directory and transfers bytes as base64. The engine moves input and output files across the process boundary. |
| Authorized runner → credential owner | `readCredential` | The caller resolves only references issued to that session. The provider owns lookup and rotation. Transport protects the value. Logs, command records and replay keep references. |
| Studio → selected auth plugin | `checkLogin` | Studio supplies the request URL, headers and optional form. The plugin verifies it and chooses identity, login URL or refusal. |
| Studio or CLI → named plugin | `readPage`, `runCli` | The UI renders structured views and isolates a failed page. The CLI emits text and preserves the exit code. The plugin obtains run data with ordinary requests. |
| Tool bridge or another plugin → plugin | Imported RPC, e.g. `countRuns` | The bridge binds caller, instance and session grants out of band and checks arguments. The handler owns its result. A plugin-to-plugin call uses the identical payload and success schema. |

Ordinary requests have one eligible handler. Registration rejects two eligible handlers, even for an unused tag, and rejects collisions with engine commands. An absent handler, foreign owner, denied caller or schema mismatch yields a diagnostic before invocation. Provider selection happens at configuration load. A saved workspace stays bound to its opener across restart. Two trackers can issue starts concurrently because each owns its discovery and reply state. Neither needs to handle a generic tracker request. A named page, CLI or tool addresses its registered owner. Lifecycle subscriptions deliver a separate request to each subscriber in stable order. Their replies have the reduction rules above.

The engine writes `start.json`, `run.json`, `trace.jsonl`, `checks.jsonl` and run inputs. Harnesses produce output files. Plugins write beneath their own `files.dir`. If GitHub crashes after a keyed call but before saving the receipt, it repeats the call and recovers the same run. Delivery of a pending post waits until the mapping exists. Git owns saved versions, branch choice and publication. A folder run needs none of those facts.

## Workflow and human answer

[workflow.ts](workflow.ts) defines `repair`. The engine runs the builder, then the test check. A failed check can consume a second try. A passed check opens a human question. The tracker or CLI supplies the run ID, a stable answer key and the person’s text to `answerReview`. The engine records the answer as input to the writer, applies the judge check and runs the final tests.

A plugin wait preserves feedback, answers, tries and rounds. Sync re-enters the same step only when every admission check clears. A human question needs an answer. A waiting parent consumes its child’s result. A parked infrastructure failure follows engine retry policy. The run schema distinguishes those cases after restart.

## Today and target

There are **22 named public types today and 6 in the target**. Count unique exported aliases, interfaces and classes in the four package entry points at `4b3fb7cb`. Count a re-export once. A schema-only value such as today’s `RunView` is callable as a schema and has a derived `.Type`, but introduces no importable type name. Count target types the same way, using [types.ts](types.ts) and [requests.ts](requests.ts) as the proposed entry points. Examples and private helpers are outside both counts.

Each row names the types that move together. Estimates are rough net physical lines in the engine, excluding plugins and tests. A repeated slice range describes the same patch. Do not add the rows.

| Current name and location | Target | Slice | Net engine lines |
| --- | --- | --- | ---: |
| `PluginRequest`, `RequestContext`, `Refused` in src/requests.ts | Retain all three. Drop tracker binding and host-specific calls. | D5/D7 dispatch | −3 to −20 |
| `Requests` in src/requests.ts | Infer registration from the imported RPC. | D5/D7 | same |
| `PluginHost` in src/plugin.ts, `RequestHost` in src/requests.ts | Loader and transport internals | D4 host removal | −40 to −90 |
| `PluginContext`, `PluginFiles`, `CliHost`, `CliVerb` in src/define.ts | One request context. Derive files and CLI input at use. | D4 | same |
| `PageHost`, `PageView`, `PageData` in src/page.ts | Read commands and `Rpc.Success<typeof readPage>` | D4 | same |
| `AuthRequest`, `AuthResult` in src/plugin.ts | Payload and success of `checkLogin` | D4 | same |
| `RunnerHost` in src/define.ts, `SandboxRunner` in src/runner.ts, `SandboxError` in src/exec.ts | Register workspace, command and file RPCs. Keep infrastructure failures distinct from a policy refusal at the transport boundary. | D6 runner operations | −15 to −45 |
| `Event`, `EventCall`, `Move`, `Issue` in src/event.ts | Source-specific input in tracker packages. Move uses the engine command’s literal union. | D2 comment interpretation | −40 to −60 |
| `RunView` value in src/requests.ts, private-to-package `Run` and `RunRecord` in src/record.ts | Public `RunView` projected from one saved record | D3 placement, D10 workspace | −15 to −25, then −45 to −100 |
| `Workflow`, `Step` in src/workflow.ts, outside package exports | Public `Workflow` with its step type inline | D7 graph boundary | about flat |
| Check result schema in src/result.ts, outside package exports | Public `CheckResult` shared by history and notices | D9 continuation | −50 to −120 including sync policy |
| `SessionResult` value in src/requests.ts and waiting fields in src/record.ts | Schema of `notices.checked` and projected run state | D8 admission | −35 to −55 |

The constructor migration has already removed `makePlugin`. The remaining work is in host adapters, the direct runner open, singleton tracker selection and the issue sweep. Move those callers before deleting their old contracts. Decode existing checkpoints on read. A saved tracker destination must migrate to its original owner or visibly refuse. A different configured tracker must never receive the write.

## Open

1. **Reply ownership.** Keep placement entirely in the tracker. Prove a crash between start, receipt and first post. Carry an opaque receipt in the engine only if replay cannot close that gap.
2. **Provider binding.** Pin the chosen runner and harness per saved session. Fail load on ambiguous eligible handlers. Try two installed runners and a config change during replay.
3. **Wait and live limits.** Return all reasons in subscriber order and intersect numeric ceilings. Recheck at sync and at live interruption. Test the cost of a credential probe and two overlapping waits.
4. **Recovery cursor.** Use an offset per session and retain output until workspace close. Require one terminal exit after reconnect. Measure retention for large remote jobs.
5. **Plugin settings.** Start with one owner-named schema and explicit locations. Try the most complex existing agent/check claim before keeping a separate claim API.
6. **Page data.** Start with text, rows and named CLI actions. Exercise the dashboard’s time series and accessible labels before settling the view union.
7. **Workflow surface.** Publish the graph input. Keep compiled steps private. Port a parallel workflow and a checks-only continuation before freezing the graph fields.
