# Engine decisions

Read the current behaviour against `ff52b895`. Each option shows the part of a TypeScript contract that would change. Option signatures are sketches (inferred), including alternatives absent from the target declarations. Recommendations are proposals unless the decision says it has landed. S22 means replacing separate plugin hosts with one public request API. S21b means moving pull catch-up out of the engine while preserving check and child-run recovery.

## D1. What happens when a start arrives twice?

**Blocks.** Acceptance of keyed starts and crash recovery.

**Names.** [run.start](names.md#name-run-start), [key](names.md#name-key), [RunView](names.md#name-type-runview), [pendingStart](names.md#name-pendingstart), [startKey](names.md#name-startkey).

The engine uses the incoming command ID as its start key and saves the input before finishing initialization. If the matching run is pending, it reads the saved input and rejects different files or text. For an already initialized run this branch returns the known run without that comparison. The target asks for a conflict check on every replay. [src/run/start.ts:116-121](../src/run/start.ts#L116).

```ts
const known = seed.startKey === undefined ? undefined : runs.find(r => r.startKey === seed.startKey);
const wanted = ({ files, call }: typeof setup) => ({ files, input: call?.input });
const before = known?.pendingStart && (yield* readStartSetup(store.getRunDir(known.id)));
if (before && !isDeepStrictEqual(wanted(before), wanted(setup)))
  return yield* new TrackerError({ message: `start ${seed.startKey} was asked before with other files or text` });
if (known) return known.pendingStart ? yield* startPendingRun(graph, known) : known;
```

- **Require a key**. `{ key: string; text: string }`. Redelivery can return the same run.
- **Allow unkeyed starts**. `{ key?: string; text: string }`. The caller cannot identify a replay after losing its reply.

**Recommendation.** Keep the call ID as the start key and reject conflicting input. Test a retry both before and after initialization, since both paths must preserve the original run.

## D2. Who interprets a plain comment?

**Blocks.** Removing tracker policy from command delivery.

**Names.** [on.comment](names.md#name-on-comment), [run.tell](names.md#name-run-tell), [run.move](names.md#name-run-move), [run.stop](names.md#name-run-stop), [Workflow](names.md#name-type-workflow), [Outcome](names.md#name-type-outcome).

An engine helper reads the workflow's comment setting to decide how a plain comment moves a run. Tracker code also interprets incoming events. A command from the CLI still needs the engine to check allowed commands and the run lock even when it came through no tracker. [src/verbs.ts:153](../src/verbs.ts#L153).

```ts
const policy = w.on.comment as Move | undefined;
```

- **Tracker interprets**. `(text: string) => 'answer' | 'back' | 'pass' | 'stop' | 'none'`. With comments disabled a plain reply can receive just a reaction.
- **Engine interprets**. `(workflow: Workflow, text: string) => Outcome | undefined`. Every source has to share tracker comment semantics.

**Recommendation.** Have the tracker select the run and send an explicit command. Keep command validation, permissions and locking at the engine so CLI callers receive the same checks.

## D3. Where does a reply destination survive a restart?

**Blocks.** Tracker reply placement and replay of external writes. The ownership change has landed.

**Names.** [thread](names.md#name-thread), [key](names.md#name-key), [run.tell](names.md#name-run-tell), [Refused](names.md#name-type-refused), [replyTo](names.md#name-replyto).

The tracker saves the destination under its own files. A later posting operation looks it up and can visibly refuse a missing destination. An engine checkpoint can still carry a comment identity, so removing every review-related field is separate work. [src/plugins/starts.ts:248](../src/plugins/starts.ts#L248).

```ts
const target = await readReplyTarget(dirname(dir), issue, c.id);
```

- **Tracker-owned placement**. `{ run: string; thread: string }`. The tracker can preserve a line reply across restart.
- **Opaque token through the engine**. `{ replyTo?: string }`. Queued calls must preserve a tracker token.

**Recommendation.** Retain the tracker-owned destination and refuse a missing target. Replay the delivery key when a crash separates the engine call from the tracker receipt.

## D4. Where does one plugin declaration execute?

**Blocks.** Plugin loading and the remaining separation of discovery from recovery.

**Names.** [definePlugin](names.md#name-defineplugin), [setup](names.md#name-setup), [instances.changed](names.md#name-instances-changed), [run.start](names.md#name-run-start).

Built-in plugins and runners already use one declaration function. The loader can import modules locally or start a process or container for a group. The discovery hook still receives tracker-shaped instance data, and the engine still scans for work as well as driving saved runs. [src/plugin.ts:159-164](../src/plugin.ts#L159).

```ts
? (
    await startGroup(spec, spec.container === undefined ? makeProcessArgs : launch, plugin =>
      openRequests(plugin, { ...Effect.runSync(Effect.orDie(readPluginHost(env))), data })
    )
  )[index]
: module && (await import(pathToFileURL(module).href)).default;
```

- **Serve every declaration**. `(plugin: ReturnType<typeof definePlugin>) => Promise<void>`. Every supported operation must cross a process boundary.
- **Also allow local loading**. `(plugin: ReturnType<typeof definePlugin>, mode: 'local' | 'served') => Promise<void>`. The same behaviour needs coverage in both modes.

**Recommendation.** Use the served path once auth, tools, pages, commands and runners work through it. Move work discovery to sources and leave recovery of stored runs with the engine.

## D5. How many plugins may answer one request?

**Blocks.** Registration, explicit provider selection and safe migration of existing work items.

**Names.** [subject.read](names.md#name-subject-read), [Subject](names.md#name-type-subject), [definePlugin](names.md#name-defineplugin), [setup](names.md#name-setup), [handle](names.md#name-handle), [RequestContext.call](names.md#name-type-requestcontext-call), [Refused](names.md#name-type-refused), [files](names.md#name-files), [ready](names.md#name-ready), [provider](names.md#name-provider), [tag](names.md#name-tag), [digest](names.md#name-digest), [PluginRequest](names.md#name-type-pluginrequest).

A subject is a provider name and a work-item ID. To read issue 7 the engine binds that subject and calls [subject.read](names.md#name-subject-read) with no payload. The tracker returns the issue title, body and events. The dispatcher looks up the reader under the subject's provider name, falling back to the configured tracker. For other, unqualified requests the registry already rejects duplicate handlers. [src/dispatch.ts:35-38](../src/dispatch.ts#L35).

```ts
const own = engineHandles[tag];
const handler = own
  ? { plugin: 'engine', ...own }
  : handlers.get(isRouted(tag) ? `${subject?.plugin ?? self.tracker?.plugin}/${tag}` : tag);
```

- **Keep provider routing**. `Map<string, Map<string, (input: unknown) => Promise<unknown>>>`. The engine continues to distinguish tracker calls.
- **Broadcast**. `(input: unknown) => Promise<unknown[]>`. Two providers may both post before the caller notices.
- **First registered**. `Map<string, (input: unknown) => Promise<unknown>>`. Plugin order can silently change the write destination.
- **Reject duplicates at load**. `(tag: string, handler: (input: unknown) => Promise<unknown>) => void`. A second owner fails even for an unused request.
- **Explicit owner selection**. `(owner: string, request: PluginRequest) => Promise<unknown>`. Every caller that chooses a provider must identify it.

**Recommendation.** Reject duplicate tags at load, with an explicit composition plugin for multiple sources, and define where each provider reads its instance files and reports readiness. Remove the singleton tracker selector in the same change and refuse a write when the saved subject belongs to another provider.

## C1. Should local admission policies form a chain?

**Blocks.** How multiple admission policies compose in the login-recovery design.

**Names.** [session.checked](names.md#name-session-checked), [RequestContext](names.md#name-type-requestcontext), [wait](names.md#name-wait), [maximum](names.md#name-maximum), [next](names.md#name-next), [costNote](names.md#name-costnote).

The engine invokes each applicable session hook. It collects wait reasons, keeps the tightest minutes limit and records watches by plugin. A hook failure becomes a wait naming the plugin. Returning the first wait would change which later hooks observe the session. In the chain option, next invokes the remaining policies in configuration order and a second or late call fails. [src/run/events.ts:240-244](../src/run/events.ts#L240).

```ts
if (patch?.minutes !== undefined) current.minutes = Math.min(patch.minutes, current.minutes ?? Infinity);
if (patch?.costNote !== undefined) current.costNote = patch.costNote;
if (patch?.wait !== undefined) waits.push(patch.wait);
if (patch?.call) call = patch.call;
if (patch?.watch) watches[hook.plugin] = patch.watch;
```

- **One admission owner**. `(usage: typeof usage.Type) => Promise<{ wait?: string; maximum?: Partial<typeof usage.Type> }>`. The plugin sets policy order, preserves wait reasons and takes the tightest ceiling per measure.
- **Local chain**. `(ctx: RequestContext, next: () => Promise<{ wait?: string }>) => Promise<{ wait?: string }>`. A blocker can stop later checks and their side effects.
- **Keep fan-out**. `(() => Promise<{ wait?: string }>)[]`. The engine remains responsible for combining replies.

**Recommendation.** The chain study recommends limiting chains to local admission, while the target declares a single owner. Prefer composing policies inside that owner (inferred), since a chain across served processes needs an additional protocol and cannot establish write ownership.

## D6. What must a page or command preserve when its host is removed?

**Blocks.** Retiring shared command callbacks in the public plugin API migration, called S22 in the notes.

**Names.** [OWNER.page.read](names.md#name-type-owner-page-read), [OWNER.cli.run](names.md#name-type-owner-cli-run), [CliHost](names.md#name-type-clihost), [RequestContext.signal](names.md#name-type-requestcontext-signal), [views](names.md#name-views), [args](names.md#name-args), [flags](names.md#name-flags), [exit](names.md#name-exit), [text](names.md#name-text), [prepare](names.md#name-prepare).

A command receives parsed arguments, flags and a host that can prepare work, drive runs and report results. In the example review command, requesting changes triggers preparation, while approving skips it. A plugin page currently reads through a host with run and history readers. The target passes the selected instance on every page and command request and returns printable text and an exit code for a command. The target CLI reply can carry a printed batch summary, but defines no structured per-item results. [Command host](../src/define.ts#L35) and [current run-count page](../examples/plugins/run-count.ts#L8). [examples/plugins/trackers/folder-cli.ts:139-143](../examples/plugins/trackers/folder-cli.ts#L139).

```ts
const n = readNumber('review', args, host);
const issue = await send(host, findPullIssue(host.instance.data, n));
if (verdict === 'changes_requested') await host.prepare('Nothing was posted.');
else await host.sync();
const body = args.slice(2).join(' ').trim();
```

- **Preserve input-dependent preparation**. `(args: string[], flags: Record<string,string[]>, signal: AbortSignal) => Promise<{ text: string; exit: number }>`. A handler validates inputs, prepares only when needed and cleans up on cancellation.
- **Fixed preparation switch**. `{ prepare: boolean }`. A single setting for review cannot distinguish approval from requesting changes.
- **Reduce page or batch support**. `(instance: string) => Promise<{ text: string }>`. Rich tables, actions or per-item reporting need an explicitly accepted loss.

**Recommendation.** Keep input-dependent preparation, batch results, output, exit codes, cancellation and cleanup. Before retiring the hosts, test a multi-item command, cancellation after preparation, a page opened in two instances with different data, and a broken page alongside a working page.

## D7. What proves the public plugin API is complete?

**Blocks.** Acceptance of the final public API migration.

**Names.** [PluginRequest](names.md#name-type-pluginrequest), [RequestContext](names.md#name-type-requestcontext), [RunView](names.md#name-type-runview), [Refused](names.md#name-type-refused), [definePlugin](names.md#name-defineplugin), [command.run](names.md#name-command-run), [command.replay](names.md#name-command-replay), [workspace.close](names.md#name-workspace-close), [file.read](names.md#name-file-read), [file.write](names.md#name-file-write), [PluginContext](names.md#name-type-plugincontext), [RunnerHost](names.md#name-type-runnerhost), [CliHost](names.md#name-type-clihost), [AuthRequest](names.md#name-type-authrequest), [AuthResult](names.md#name-type-authresult), [HookContext](names.md#name-type-hookcontext), [SessionHook](names.md#name-type-sessionhook).

Requests already declare input, success and error schemas. The dispatch path checks the schema digest and the runner streams command lines and exit information. The sandbox also opens a runner directly, and issue synchronization still interprets pull requests. The proposed [SDK](README.md#sdk) leaves private execution and tracker policy to their owners. [src/sandbox.ts:63-66](../src/sandbox.ts#L63).

```ts
  yield* Effect.addFinalizer(() => Effect.sync(() => opened.delete(work.dir)));
  opened.set(work.dir, { ...(tools && { tools }), ...(replay && { replay }) });
  return Object.assign(work, found);
});
```

- **Accept declarations alone**. `typeof definePlugin`. Local examples establish type compatibility only.
- **Require working transports**. `(r: PluginRequest, input: unknown, signal: AbortSignal) => Promise<unknown>`. Served plugins must demonstrate the same outcomes and cleanup as local implementations.

**Recommendation.** Require auth, pages, CLI, tools, explicit provider choice and workspace transfer through schema-checked calls with redacted secrets. Exercise streaming, reconnect, cancellation and cleanup on local, Docker and remote execution, audit public imports and domain fields, report line growth and pass the full check.

## D8. How does a plugin pause and release a run?

**Blocks.** Admission before opening a workspace, including secondary sessions. The locked recheck has landed.

**Names.** [session.checked](names.md#name-session-checked), [wait](names.md#name-wait), [maximum](names.md#name-maximum), [RunRecord.state](names.md#name-type-runrecord-state), [tries](names.md#name-tries), [rounds](names.md#name-rounds).

A policy can supply a reason to wait and a ceiling. The engine converts a failed policy call into a visible wait and checks admission again under the run lock before starting work. A live limit breach interrupts the session. A workflow question and completion of a child already have distinct paths. [src/run/events.ts:233-238](../src/run/events.ts#L233).

```ts
const patch = yield* runHook(hook, current, SessionResult, hook.session, [], hookInput).pipe(
  Effect.catch(e =>
    Effect.succeed<typeof SessionResult.Type>({
      wait: `the ${hook.plugin} plugin failed: ${formatCause(e)}`,
    })
  )
```

- **Recheck admission**. `() => Promise<{ wait?: string }>`. Clearing a limit lets the same step continue without consuming a try.
- **Explicit wake command**. `(id: string, why: string) => Promise<void>`. A separate caller must know when the blocking condition clears.

**Recommendation.** Keep the locked admission check and preserve feedback, tries and rounds. Keeping a reason separate from a question lets the engine resume without inventing a human answer.

## D9. What must survive a restart when only checks need to run again?

**Blocks.** Moving base-branch catch-up into a plugin without spending another agent try.

**Names.** [run.check](names.md#name-run-check), [continuation](names.md#name-continuation), [session.checked](names.md#name-session-checked), [CheckResult](names.md#name-type-checkresult), [result.changed](names.md#name-result-changed), [transition](names.md#name-transition), [pendingChecks](names.md#name-pendingchecks), [outcome](names.md#name-outcome), [Workflow](names.md#name-type-workflow), [Issue](names.md#name-type-issue), [Run](names.md#name-type-run), [Graph](names.md#name-type-graph).

When a pull's base changes, the engine opens the checkout and merges or rebases the work. It saves the moved revision and can start a conflict-resolution child. Failed checks can send the run back with the failure and the new base context. Existing pending checks are final workflow checks. Before running the tests, the engine asks [session.checked](names.md#name-session-checked) whether the session may proceed. The workflow verdict comes from the checks. A passing run can stay ready for merge, while a failing run can go back to the builder. [Current catch-up checks](../src/run/pull/follow.ts#L240) and [final checks](../src/workflow.ts#L245). [src/run/sync.ts:405-407](../src/run/sync.ts#L405).

```ts
const next = caught?.outcome && transition(w, caught.run, caught.outcome);
if (caught?.outcome && next) yield* s.record(caught.run, caught.outcome, next);
else if (caught) yield* writeRun(graph, caught.run);
```

- **Keep catch-up in core**. `(workflow: Workflow, run: Run, graph: Graph, pull: NonNullable<Issue['pull']>) => unknown`. Recovery continues to depend on git facts.
- **Save check names**. `{ continuation?: readonly string[] }`. A restart can select tests without repeating the agent, but names alone identify neither the checked revision nor an already consumed outcome.
- **Also identify the operation**. `{ key: string; checks: readonly string[] }`. A replay can be correlated with the plugin's saved workspace version (inferred).

**Recommendation.** Have the plugin own the update, conflicts and retries, and save the checks-only work in the engine before execution. Prove recovery on both sides of recording the check result so exactly one workflow outcome reaches the transition, with admission checked separately.

## D10. Which workspace facts belong in the engine?

**Blocks.** Removing git from workspace creation and checks.

**Names.** [Checkout](names.md#name-type-checkout), [workspace.open](names.md#name-workspace-open), [workspace.close](names.md#name-workspace-close), [dir](names.md#name-dir), [command.run](names.md#name-command-run), [CheckResult](names.md#name-type-checkresult), [saved](names.md#name-saved).

A checkout currently includes a directory, base, head and git environment. The sandbox forwards git operations and also attaches the selected runner to a checkout. Catch-up reads the branch and commits while preparing inputs for checks. [src/types.ts:5-11](../src/types.ts#L5).

```ts
export const Checkout = Schema.Struct({
  dir: Schema.String,
  base: Schema.mutableKey(Schema.String),
  head: Schema.mutableKey(OptionalText),
  published: Schema.mutableKey(OptionalText),
  git: Schema.Struct({ GIT_DIR: Schema.String, GIT_WORK_TREE: Schema.String, GIT_INDEX_FILE: OptionalText }),
  input: Schema.String,
```

- **Engine snapshots**. `{ dir: string; saved?: string }`. Core must define the lifetime of version handles.
- **Plugin-owned versions**. `{ dir: string }`. A command can run outside git while its opener handles transfer and cleanup.

**Recommendation.** Keep identity, directory, mounts, environment, cancellation, cleanup, lifecycle timing, check order and results, and durable waits in core. Test a directory without git through both runners before moving saved versions and check inputs into plugins.

## D11. How do plugins learn which instances changed or stopped?

**Blocks.** Instance lifecycle, idle discovery and foreground draining.

**Names.** [instances.changed](names.md#name-instances-changed), [instances.read](names.md#name-instances-read), [due](names.md#name-due), [run.list](names.md#name-run-list).

The engine currently serves an instance list on request. The change hook also pushes an ordered list on configuration changes, including projects with no runs, and sends an empty list on shutdown. A returned deadline lets the foreground command wait for pending work. The target's per-instance payload does not yet describe removal or shutdown. [src/run/watch.ts:189-193](../src/run/watch.ts#L189).

```ts
const sent = t.last.then(tell).catch((e: Error) => {
  throw new Error(`${plugin}: instances.changed failed: ${e.message}`);
});
t.last = sent.catch(() => {});
return sent;
```

- **Keep list notification and query**. `(instances: readonly string[]) => Promise<{ due?: number }>`. A listener sees removal and idle projects.
- **Per-instance discovery**. `(instance: string) => Promise<{ due?: number }>`. Shutdown needs a separate signal.
- **Poll the list**. `() => Promise<readonly string[]>`. Polling alone can miss ordered changes.

**Recommendation.** Retain ordered changes and shutdown plus on-demand listing until the replacement proves equivalent. Remove the deadline only after a foreground invocation can wait for and drain pending events exactly once.

## D12. Where does experiment metadata live?

**Blocks.** Run-record ownership. The migration to owner files has landed.

**Names.** [RunRecord](names.md#name-type-runrecord), [RunView](names.md#name-type-runview), [files](names.md#name-files), [trace.write](names.md#name-trace-write), [meta](names.md#name-meta).

The public start input has no arbitrary metadata field. Bench writes a case and arm association beside the run and tune writes a variant association there. Plugins have a private state directory and can append evidence to the engine trace. [bench/runs.ts:96](../bench/runs.ts#L96).

```ts
writeFileAtomic(join(data, id, 'bench.json'), pinned);
```

- **Owner files**. `{ run: string; dir: string }`. Experiment readers must open their association file.
- **Caller metadata**. `{ meta?: Record<string,unknown> }`. The engine would persist arbitrary caller data again.

**Recommendation.** Keep the migrated owner files and explicit engine fields. This lets experiment formats change without changing the engine checkpoint.

## D13. Who detects a rejected model login and resumes the run?

**Blocks.** Harness recovery and the signal that triggers a fresh admission check.

**Names.** [session.finish](names.md#name-session-finish), [rejected](names.md#name-rejected), [session.checked](names.md#name-session-checked), [wait](names.md#name-wait), [login.check](names.md#name-login-check), [ended](names.md#name-ended), [reference](names.md#name-reference).

Session execution recognizes a login failure in provider output. The step driver then stops the workflow and asks for a new run. Studio authenticates visitors through a separate request. The target harness can report a rejected session, but its typed result does not specify a reusable credential probe. [src/run/steps.ts:168-169](../src/run/steps.ts#L168).

```ts
if (e._tag === 'SessionStop' && e.reason === 'login')
  return settle({ kind: 'stop', why }, transition(w, current, { kind: 'stop', why: rejected }), 'login');
```

- **Engine detection**. `{ ended: 'login' }`. A provider text change can require a core patch.
- **Harness detection and probe**. `{ rejected: string; reference: string }`. The owner can retry access and keep the original run waiting (inferred).

**Recommendation.** Design the harness end fact and a cheap probe for the same credential and execution environment first. Resume the same step through normal admission when the probe succeeds.

## D14. Does a session upload need a permanent copy?

**Blocks.** Lifetime of bytes passed from an agent to a tool.

**Names.** [upload](names.md#name-upload), [readFile](names.md#name-readfile), [file.read](names.md#name-file-read), [ref](names.md#name-ref), [hash](names.md#name-hash), [bytes](names.md#name-bytes).

An agent sends PNG or JPEG bytes to its protected session endpoint. The tool server holds the bytes under a one-use reference and saves another copy by content hash. Reading or closing clears the memory copy, while the disk copy has no expiry. Built-in tracker posting and Studio do not use that copy to attach the image. [src/tools.ts:64-68](../src/tools.ts#L64).

```ts
await note('read', { ref, bytes: file.bytes.length, type: file.type, hash: file.hash });
ensureOpen(signal, 'session closed');
if (!files.delete(ref)) throw new Error('unknown, expired or outside this session');
total -= file.bytes.length;
return { type: file.type, bytes: new Uint8Array(file.bytes) };
```

- **Keep both copies**. `(bytes: Uint8Array) => Promise<{ ref: string; hash: string }>`. Disk usage can keep growing.
- **Session-only**. `(bytes: Uint8Array) => Promise<{ ref: string }>`. A tool must read before session close.
- **Storage plugin**. `(bytes: Uint8Array) => Promise<{ reference: string }>`. A selected provider owns retention.

**Recommendation.** Prove a tool can consume the upload once before removing future disk saves. Treat deletion of existing copies as a separate choice.

## D18. Which workflow version drives a saved run?

**Blocks.** Workflow loading, migration and restart semantics.

**Names.** [Workflow](names.md#name-type-workflow), [run.restart](names.md#name-run-restart), [RunRecord](names.md#name-type-runrecord), [version](names.md#name-version), [updates](names.md#name-updates).

The step driver uses the loaded workflow. It adjusts the graph used for a run with run-specific limits. That adjustment does not reload the original workflow files, so edited definitions can affect later steps. [src/folder.ts:413-414](../src/folder.ts#L413).

```ts
export const makeRunGraph = (graph: Graph, run: Pick<Run, 'minutes'>): Graph =>
  run.minutes === undefined ? graph : { ...graph, limits: { ...graph.limits, minutes: run.minutes } };
```

- **Pin the start version**. `{ workflow: string; version: string }`. Recovery needs the matching files and a rule for older runs.
- **Use live definitions**. `{ workflow: string }`. A changed step or check can alter an existing run.
- **Permit an operator override**. `{ workflow: string; version: string; updates: boolean }`. Each workflow can choose when edits take effect.

**Recommendation.** Pin the starting files by default and let the operator allow live updates per workflow. Define how a restart selects its version and how to read older runs before changing the loader.

## D21. Who groups spending across runs?

**Blocks.** Daily or per-bot budgets and any additional engine read contract.

**Names.** [run.history](names.md#name-run-history), [status.changed](names.md#name-status-changed), [files](names.md#name-files), [usage](names.md#name-usage), [usd](names.md#name-usd), [RunView](names.md#name-type-runview).

The current totals reader stores its position in check and trace history and the accumulated measurements for one run. The limits plugin also maintains its own state. The target gives a plugin access to per-run history and status notifications, but does not define an aggregate query. [src/run/totals.ts:9-14](../src/run/totals.ts#L9).

```ts
export const Total = Schema.Struct({
  scope: Schema.Struct({ run: Schema.String }),
  read: Schema.Struct({ trace: Schema.Finite, checks: Schema.Finite }),
  measures: Schema.Record(Schema.String, Measure),
  value: Schema.Record(Schema.String, Schema.Unknown),
});
```

- **Engine grouping**. `(group: string) => Promise<number>`. Core must understand grouping and the period boundary.
- **Plugin grouping**. `(run: RunView, key: string) => Promise<void>`. The budget owner persists its group totals and delivery cursor.

**Recommendation.** Prove a daily budget using plugin files and saved run history. Add an engine field only if the proof identifies a fact the plugin cannot read.

## D25. Who starts and stops plugin services?

**Blocks.** Ownership of the plugin host life cycle.

**Names.** [definePlugin](names.md#name-defineplugin), [setup](names.md#name-setup), [RequestContext.signal](names.md#name-type-requestcontext-signal), [group](names.md#name-group), [container](names.md#name-container).

The loader recognizes groups of configured plugins. It selects a process launcher or container launcher for a group and starts the host. It also has a module-loading path. An externally managed service URL would require a new ownership contract. [src/plugin.ts:140-144](../src/plugin.ts#L140).

```ts
if (!isRecord(value) || (value.container === undefined && value.group === undefined)) return { key, module, name };
const container =
  value.container === undefined
    ? undefined
    : (parseSettings(ContainerSettings, value.container, `${key}.container`) as typeof ContainerSettings.Type);
```

- **Managed host**. `{ group: string; container?: object }`. The engine controls the host lifetime.
- **External host**. `{ url: string }`. An operator must provide service availability and shutdown.

**Recommendation.** Keep managed hosts until a concrete deployment needs external ownership. Both host models should expose the same plugin declaration and request contracts.

## D36. Which tool behaviours must survive the API change?

**Blocks.** Acceptance of the tool invocation and settlement contracts.

**Names.** [definePlugin.tools](names.md#name-defineplugin-tools), [tool.call](names.md#name-tool-call), [subject.settle](names.md#name-subject-settle), [command.run](names.md#name-command-run), [Refused](names.md#name-type-refused), [PluginRequest](names.md#name-type-pluginrequest).

Agents declare tools by name and bare names must resolve to one loaded provider. Shell steps can invoke tools through the CLI bridge. Remote execution can replay tool calls from the command output. Writes are settled on step pass, and refused writes can fail the step. [src/run/attempt.ts:288-292](../src/run/attempt.ts#L288).

```ts
const env = makeScriptEnv(work, run.subject);
const out = yield* runShell(script, graph, work.dir, env, 'none', replay ? undefined : mcp);
const { refused, reply } =
  replay && mcp ? yield* replay.take(out.output, mcp) : { refused: [], reply: out.output };
return { out, refused, reply };
```

- **Preserve settlement**. `(writes: Rpc.Payload<typeof SettleSubject>) => Promise<Rpc.Success<typeof SettleSubject>>`. A refused write remains observable as a failed step.
- **Change delivery to direct calls**. `(request: PluginRequest, input: unknown) => Promise<unknown>`. Remote callers need a working direct tool connection before retiring replay.

**Recommendation.** Keep the existing tool behaviour and verify it through a real served tool and remote runner. Remove replay only after direct calls preserve settlement and refusal behaviour.

## D37. Which old configuration fields still have readers?

**Blocks.** Removing fields from workflow, agent and instance input schemas.

**Names.** [Workflow](names.md#name-type-workflow), [agent](names.md#name-agent), [does](names.md#name-does), [needs](names.md#name-needs).

The step parser still accepts agent, skill, limits and dependency fields. Compilation turns dependencies into report reads. The older cleanup list also mentions issue branches, feedback restarts, milestone and auth settings, workflow agent, step returns and reads, and agent session. That list does not establish which keys the current parsers accept. In the sketches, LegacyStepInput denotes the older file format and CurrentStepInput denotes the format accepted after migration. [src/workflow.ts:170](../src/workflow.ts#L170).

```ts
...(s.needs !== undefined && { reads: s.needs }),
```

- **Remove unused keys**. `type StepInput = Omit<LegacyStepInput, 'reads' | 'returns'>`. This candidate needs proof that old workflow files can still load or receive a migration error.
- **Keep a compatibility reader**. `type StepInput = CurrentStepInput & { reads?: string[] }`. The loader must define how an older reads field maps to report inputs.

**Recommendation.** Inventory the parser, consumer and migration for each candidate before proposing a deletion. Decide each field individually so old configuration receives an explicit outcome.

## D38. Which execution features need another public interface?

**Blocks.** Child input and results, checkout-free execution, visitor posting and persistent host tools.

**Names.** [run.start](names.md#name-run-start), [run.read](names.md#name-run-read), [run.tell](names.md#name-run-tell), [workspace.open](names.md#name-workspace-open), [tool.call](names.md#name-tool-call), [login.check](names.md#name-login-check), [RunView](names.md#name-type-runview), [RequestContext](names.md#name-type-requestcontext).

The engine exposes start, read and text delivery. The sandbox acquires a checkout for execution. The target runner opens a directory and the harness returns text, a question or rejection. Neither target contract specifies how a persistent computer or visitor identity is carried into a tool. [src/sandbox.ts:57-63](../src/sandbox.ts#L57).

```ts
const work = yield* Effect.acquireRelease(
  send(OpenWorkspace, { ...at, owner: startHeartbeat() }),
  work => Effect.orDie(send(CloseWorkspace, { work: work.dir })),
  { interruptible: true }
);
const { lines: _, tools, replay, ...found } = yield* o.runner.open(work, graph);
yield* Effect.addFinalizer(() => Effect.sync(() => opened.delete(work.dir)));
```

- **Compose existing calls**. `(ctx: RequestContext, input: string) => Promise<RunView>`. A child can receive text and report back through existing commands.
- **Add a missing contract**. `{ child: string; result: unknown }`. A typed child result needs a schema and durable delivery (inferred).

**Recommendation.** Prove a flow for each proposed feature with existing requests first. Add only the missing input, identity, lifetime or result established by that flow.

## D39. Where does retry and debounce state belong?

**Blocks.** Cross-restart delivery receipts, tracker delays and enforcement of execution limits.

**Names.** [key](names.md#name-key), [operation](names.md#name-operation), [files](names.md#name-files), [session.checked](names.md#name-session-checked), [trace.write](names.md#name-trace-write).

The tracker consumes offered events and looks up runs for their issues. The limits plugin reads usage and plugin-owned files during admission. The engine already controls when work can enter execution. The proposed tracker delay and handling of duplicate replies after a crash still need a replay test. [src/plugins/starts.ts:168](../src/plugins/starts.ts#L168).

```ts
const runs = await call(engine.listRuns, { instance: i.name, subject: String(m.issue) });
```

- **Plugin bookkeeping**. `{ key: string; due?: number }`. Tracker files can persist the delivery and its next eligible time.
- **Engine bookkeeping**. `{ id: string; due?: number; maximum?: number }`. Tracker timing and aggregate policy become checkpoint fields.

**Recommendation.** Keep retry receipts, debounce timing and policy limits in the owning plugin. Give the engine only the concurrency enforcement needed to serialize execution, then test a crash between posting and saving a receipt.

## D40. Which configuration and container boundaries need a contract?

**Blocks.** Runner, loader and service ownership in a deployed engine.

**Names.** [definePlugin](names.md#name-defineplugin), [workspace.open](names.md#name-workspace-open), [readonly](names.md#name-readonly), [network](names.md#name-network), [command.run](names.md#name-command-run), [runner.exec](names.md#name-runner-exec).

The loader reads group and container configuration when assembling plugin hosts. The command profile already represents network access and a read-only setting. The notes propose container-only config evaluation, one settings file, host-owned network enforcement and a socket runner. The inputs do not establish which install-script traffic the current deployment permits. [src/requests.ts:304-309](../src/requests.ts#L304).

```ts
profile: Schema.Struct({
  network: Schema.Literals(['none', 'proxy', 'open']),
  readonly: Schema.optionalKey(Schema.Literal(true)),
  limits: Schema.optionalKey(CommandLimits),
  tools: Schema.optionalKey(Schema.Struct({ url: Schema.String, host: Schema.String })),
}),
```

- **Retain present boundaries**. `{ network: 'none' | 'proxy' | 'open'; readonly?: true }`. Current callers can keep describing execution constraints.
- **Move enforcement to a runner service**. `(input: Rpc.Payload<typeof runner.exec>) => AsyncIterable<typeof chunk.Type>`. A host must apply the constraints and own the connection (inferred).

**Recommendation.** Prove restart of a deployed engine and audit configuration evaluation and network access first. Decide settings consolidation, read-only workspaces, host network rules and a socket-backed runner individually.

## D41. Which plugin API types should stay public?

**Blocks.** Package exports and migration away from engine implementation imports.

**Names.** [PluginRequest](names.md#name-type-pluginrequest), [RequestContext](names.md#name-type-requestcontext), [RunView](names.md#name-type-runview), [Refused](names.md#name-type-refused), [Workflow](names.md#name-type-workflow), [CheckResult](names.md#name-type-checkresult), [definePlugin](names.md#name-defineplugin).

The plugin entry point exports host types, tracker helpers, events and page types. Plugin authors can therefore depend on several separate engine concepts. The proposed [SDK](README.md#sdk) exposes requests, context, run views, refusals, workflow input and check output. [src/plugin.ts:51-55](../src/plugin.ts#L51).

```ts
export { PositiveInt } from './event.ts';
export type { PluginContext, PluginFiles, RunnerHost, CliHost, CliVerb } from './define.ts';
export { type RequestContext, type RequestHost, definePlugin, makeHandler } from './define.ts';
export { FindSubjects, findSubjects, ReadBase, ReadSubject } from './subjects.ts';
export { ReadEvents } from './plugins/requests.ts';
```

- **Retain current exports**. `typeof import('../src/plugin.ts')`. Existing consumers continue importing tracker and host helpers.
- **Publish a supported subset**. `export type { PluginRequest, RequestContext, RunView, Refused, Workflow, CheckResult }`. Authors derive request-specific payloads and migrate private imports.

**Recommendation.** Derive the supported list from actual external plugin imports and enforce the resulting boundary. Keep the existing merge permission rule until its separate policy decision.

## D42. What is the destination of a subjectless reply?

**Blocks.** Run subject and CLI input contracts.

**Names.** [Subject](names.md#name-type-subject), [RunRecord](names.md#name-type-runrecord), [run.tell](names.md#name-run-tell), [thread](names.md#name-thread).

The saved run schema permits an absent subject. The operational run schema requires one, and commands still use subject numbers in several places. The target delivers text by run ID and instance. It leaves external posting destinations with the source. [src/record.ts:121](../src/record.ts#L121).

```ts
export const RunRecord = Schema.Struct({ ...RunFields, subject: Schema.optionalKey(Subject) });
```

- **Explicit external destination**. `{ run: string; thread: string }`. A provider can post when a destination exists.
- **Run-local text**. `{ id: string; instance: string; key: string; text: string }`. A subjectless run can accept input without an external thread.

**Recommendation.** Specify the destination and visible refusal for a subjectless external post first. Prototype the proposed patch comparison flag (`--against`, the revision to compare with), and recover the original output and open-kind proposals before renaming the loop command.

## D43. Who restores tracker-owned facts?

**Blocks.** Optional restoration in discovery and startup.

**Names.** [instances.changed](names.md#name-instances-changed), [runs.restore](names.md#name-runs-restore), [status.changed](names.md#name-status-changed), [key](names.md#name-key), [RunView](names.md#name-type-runview).

Tracker startup asks the engine whether restore data is needed. It reads checkpoints and submits them on a second call when requested. A tracker also translates labels and reviews to engine operations. The target removes the restore request while assigning saved-run recovery to the engine. [src/plugins/starts.ts:284-285](../src/plugins/starts.ts#L284).

```ts
if ((await call(engine.restoreRuns, { instance: instance.name })).needed)
  await call(engine.restoreRuns, { instance: instance.name, runs: await read() });
```

- **Always supply checkpoints**. `(instance: string) => Promise<RunView[]>`. Every source has to implement restoration.
- **Optional tracker recovery**. `(instance: string) => Promise<{ due?: number }>`. A source can reconcile its private delivery state independently of saved engine runs.

**Recommendation.** Keep tracker restoration optional and recover engine-owned runs from the engine store. Verify restart without new deliveries and a tracker with pending deliveries before removing the existing restore path.

## D44. How should parallel steps declare their report inputs?

**Blocks.** The workflow type and migration of parallel steps.

**Names.** [Workflow.steps](names.md#name-type-workflow-steps), [does](names.md#name-does), [agent](names.md#name-agent), [needs](names.md#name-needs), [reads](names.md#name-reads).

The compiler checks that dependencies name earlier steps. It can place steps with matching dependencies beside one another and restricts what those steps may declare. It also uses dependency names as report reads. The target example has only one agent per step. [src/workflow.ts:140-145](../src/workflow.ts#L140).

```ts
if (s.needs && !(before && (s.needs.includes(before) || isSameNeeds(s.needs, files[before]!.needs))))
  say(`${key}.needs`, `name ${before ?? 'an earlier step'}, or the same steps as it to run beside it`);
const beside = order.filter(n => n !== stepName && isSameNeeds(s.needs, files[n]!.needs));
const extra = Object.keys(s).filter(k => !['agent', 'skill', 'needs'].includes(k));
if (beside.length > 0 && extra.length > 0)
  say(key, `a step that runs beside others holds only agent, skill and needs, not ${extra.join(', ')}`);
```

- **Multiple agents in one step**. `{ agent: readonly string[] }`. Parallel execution is explicit but report inputs remain implicit.
- **Add explicit reads**. `{ agent: readonly string[]; reads: readonly string[] }`. A consumer can name which earlier reports enter its prompt.
- **Dependencies imply reads**. `{ agent: string; needs: readonly string[] }`. One field controls both order and prompt content.

**Recommendation.** Prefer the multiple-agent form with explicit report reads, subject to compiler and migration review. Demonstrate a parallel group and its downstream consumer before changing the target workflow type.

## D45. Must a plugin identify a parent when starting a child?

**Blocks.** Child runs for triage and conflict resolution.

**Names.** [run.start](names.md#name-run-start), [key](names.md#name-key), [parent](names.md#name-parent), [child](names.md#name-child), [RunRecord.state](names.md#name-type-runrecord-state), [RunView](names.md#name-type-runview), [RequestContext](names.md#name-type-requestcontext).

An internal start takes the originating run from the command and uses the command ID as the start key. The conflict resolver explicitly seeds a child with the blocked run as parent. The public start request lacks a parent field. The waiting parent consumes the child outcome through engine synchronization. [src/run/pull/follow.ts:207-209](../src/run/pull/follow.ts#L207).

```ts
const resolved = { ...seed, parent: run.id, ...(run.checkout && { checkout: run.checkout }) };
if (yield* startWorkflowRun(graph, { workflow: resolver.name, issue: readIssueNumber(run.subject) }, resolved))
  return { run: current };
```

- **Use origin**. `(ctx: RequestContext, text: string) => Promise<RunView>`. A plugin can reuse existing calls if the engine preserves their origin.
- **Validate an explicit parent**. `{ instance: string; workflow: string; key: string; text: string; parent?: string }`. The engine must check the link and restore the parent's durable wait.

**Recommendation.** Test triage starting implementation and conflict resolution reporting to a blocked run with the existing start key first. Add a validated parent only if the link gets lost, and prove that retrying a moved push consumes no extra try.

## Engine and plugin split

These five proposed changes come from the domain audit. The proposed shapes are design sketches (inferred). The target start request currently omits a subject entirely. Choosing whether an opaque subject crosses the engine boundary is part of moves one and four.

### 1. Work items and activity

Today the engine defines [Issue](names.md#name-type-issue), [Comment](names.md#name-type-comment) and [Event](names.md#name-type-event), including review kinds, labels and trust. The tracker can interpret those private facts and send only a work identity and an event it understands. A ready label on issue 7 then becomes a keyed start. [src/event.ts:21](../src/event.ts#L21) and [src/event.ts:60](../src/event.ts#L60).

```ts
type Before = Pick<Event, 'issue' | 'kind' | 'comment' | 'review' | 'label'>
type After = { subject: Subject; key: string; kind: string; data: unknown }
```

### 2. Discovery and recovery

The engine scans open issues and active runs. The current signature takes the loaded graph, an optional function for starting concurrent work, and numbered gates that serialize work per issue. The source can discover new work and send [run.start](names.md#name-run-start) or [run.tell](names.md#name-run-tell). The engine can drive stored run IDs directly, including pending starts, cleanup and final checks. D11 covers the deadline currently consumed by the foreground command. [src/run/scan.ts:49](../src/run/scan.ts#L49) and [bin/foreground.ts:28](../bin/foreground.ts#L28).

```ts
type Before = Parameters<typeof scanIssuesAndRunningRuns>
type IssueGateKey = number
type Discover = (instance: string) => Promise<{ due?: number }>
type DriveSaved = (run: Pick<RunView, 'instance' | 'id'>) => Promise<void>
```

### 3. Pull updates and conversations

Catch-up reads branch history, tries to merge or rebase, counts failed writes and may start a resolver. Pull and comment handling in synchronization and side conversations move to the tracker or git owner. After updating the branch, that owner sends [run.check](names.md#name-run-check) and the engine records the ordinary check result. [src/run/pull/follow.ts:147](../src/run/pull/follow.ts#L147), [src/run/sync.ts:392](../src/run/sync.ts#L392) and [src/run/aside.ts:122](../src/run/aside.ts#L122).

```ts
type Before = (workflow: Workflow, run: Run, graph: Graph, pull: NonNullable<Issue['pull']>) => unknown
type After = { instance: string; id: string; key: string; checks: [string, ...string[]] }
```

### 4. Identity for locks, writes and commands

The start lock uses an issue number. The same issue number identifies the start gate, contributes to the key for an external write and appears in the CLI flag. In the audit proposal the complete [Subject](names.md#name-type-subject) includes the provider, so two sources can both own item 7. A CLI lookup would take `--subject` in place of `--issue`. Run commands in the target already address an instance and run ID. [src/run/start.ts:111](../src/run/start.ts#L111), [src/run/scan.ts:15](../src/run/scan.ts#L15), [src/run/settle.ts:104](../src/run/settle.ts#L104) and [bin/run.ts:395](../bin/run.ts#L395).

```ts
type Before = (issue: number) => string
type After = (instance: string, subject: { plugin: string; id: string }) => string
```

### 5. Forge-specific setup, links and imports

Core formats an issue URL and the CLI checks the tracker name. GitHub App setup, URL parsing in Studio and forge-specific imports also belong with the integration. A tracker can supply display text and a link for its own work item. [src/status.ts:27](../src/status.ts#L27), [bin/run.ts:544](../bin/run.ts#L544), [bin/setup-app.ts:58](../bin/setup-app.ts#L58), [studio/src/runs/locate.ts:7](../studio/src/runs/locate.ts#L7) and [src/sandbox.ts:7](../src/sandbox.ts#L7).

```ts
type Before = (github: string, issue: number) => string
type After = (subject: Subject) => Promise<{ title: string; url?: string }>
```

<!-- code: src/event.ts src/run/scan.ts src/run/pull/follow.ts src/run/start.ts src/status.ts -->

## D46. Input request name

At stack tip `ddc72fde`, a plugin or operator sends text to the engine with `run.tell`. The engine handles it as `answer`. At a human wait, the text answers the step. If the run is busy with an agent or plugin, the engine refuses with `busy`. For an ended run that can take an answer, the engine queues the call, sets `pendingCalls` and reopens the run to handle it. If no step can answer, the engine refuses. A harness sees the text only as input to the next agent step. <!-- code: src/engine.ts src/run/instruction.ts src/run/sync.ts -->

| Name | What it tells the caller |
| --- | --- |
| `run.answer` | Matches the engine verb and names what the text does at a human wait. Recommended. |
| `run.input` | Names the payload. The caller needs the state rules to know when the engine accepts it. |
| `run.tell` | Keeps the existing request name. The name leaves the receiver and effect unclear. |

The owner picks the public name. Until then the declaration is [run.tell](names.md#name-run-tell).

## D47. Word names

For each request or hook, name who acts, what they act on and what they do. Each row gives the request name and any TypeScript member used for it. Step registrations are exploratory. The owner can pick each row separately. These are proposals (inferred).

| Word or request name | Meaning | Possible confusion | Recommendation and options |
| --- | --- | --- | --- |
| Instance | One configured project supplies workflows and holds their runs. | Also used for a process or an object. | Use `project instance` when describing deployment. Keep `instance` in requests. |
| Workflow | A named definition lists steps and how to move between them. | A reader may mistake the definition for a live run. | Keep `workflow`. Use `workflow definition` beside saved run data. |
| Run | One execution of one workflow. | Also a verb for executing a command. | Keep `run`. Say `workflow run` beside commands. |
| Step | A named part of the workflow. | A visit to the step may sound like another definition. | Use `workflow step` at the boundary and `step` inside a workflow. |
| Attempt | One try at the current step. | Could mean a request retry or a whole run. | Prefer `StepAttempt` to `stepTry`. |
| Session | The harness can open or resume an agent conversation. | Studio login and a command stream also use session IDs. | Prefer `HarnessSession` to `agentSession` for the agent conversation. Review the interrupt separately in U17. |
| Plugin | A named extension registers calls or hooks. | The word alone leaves its job open. | Keep `plugin`. Name the job when relevant. |
| Source | A plugin chooses when to send work to the engine. | Could mean a repository or an event's origin. | Use `starting plugin` when discussing who called `run.start`. |
| Runner | A plugin opens workspaces and executes commands there. | Sounds like the engine driving the workflow. | Use `sandbox runner`. Its status as a plugin kind is open in U21. |
| Subject | The plugin name and its local item ID identify where a run belongs. | The word hides ownership. A reply can also need a thread within that item. | First test whether the engine needs the pair (U23). If kept, prefer `workItem`. Other options are `item`, `owner`, `origin`, `replyTo` and `subject`. Today `origin` and `replyTo` already carry other data. |
| Key | A caller keeps one ID for the first call and all its retries. | A fresh request ID on each try would repeat the action. Settings and secrets also use “key”. | Prefer `retryId`. Alternatives are `dedupeId`, `requestId`, `idempotencyKey` and `key`. |
| [status.changed](names.md#name-status-changed) (`notices.changed`) | The engine sends plugins the run and its current step. | Status could mean an issue label. A step can change while the run stays running. | Prefer `run.statusChanged`. Other options are `run.changed` and `on.runChanged`. |
| [run.start](names.md#name-run-start) (`engine.startRun`) | Starts a workflow once for a delivery key and returns the saved run. | Could mean launch a process. The run is a workflow. | Keep `run.start`. |
| [run.tell](names.md#name-run-tell) (`engine.tellRun`) | The engine accepts text for a human wait or queues input for an ended run. | Could mean send text straight to the harness. | Prefer `run.answer`. Alternatives are `run.input` and `run.tell` (D46). |
| [run.move](names.md#name-run-move) (`engine.moveRun`) | Asks the engine to pass a step or send the run back. | Sounds like moving a run to another project. | Prefer `run.moveStep`. |
| [run.stop](names.md#name-run-stop) (`engine.stopRun`) | Ends the workflow and records why. | Could mean pause. This ends the run. | Keep `run.stop`. |
| [session.end](names.md#name-session-end) (`engine.endSession`) | Interrupts the current execution attempt. | Sounds like closing a harness conversation. | Prefer `run.interruptAttempt`. |
| [run.resume](names.md#name-run-resume) (`engine.resumeRun`) | Asks the engine to continue a parked run. | A parked run and a parked harness session can both resume. | Keep `run.resume`. |
| [run.restart](names.md#name-run-restart) (`engine.restartRun`) | Restarts a run, optionally at a named step. | A restart can begin at a chosen step. | Keep `run.restart`. |
| [run.archive](names.md#name-run-archive) (`engine.archiveRun`) | Sets whether a run is archived. | The same call can also restore listing visibility. | Prefer `run.setArchived`. |
| [run.unarchive](names.md#name-run-unarchive) (`engine.unarchiveRun`) | Restores a run to the active listing through a separate command today. | A second action hides the shared archived flag. | Remove the public request. |
| [run.check](names.md#name-run-check) (`engine.checkRun`) | Queues named workflow checks without another agent attempt. | Could mean read the run's health. | Prefer `run.queueChecks`. |
| [run.read](names.md#name-run-read) (`engine.readRun`) | Returns the public record of a single run. | A reader might expect the full trace. | Keep `run.read`. |
| [run.list](names.md#name-run-list) (`engine.listRuns`) | Lists the public records in one instance. | The scope of the listing is unclear. | Prefer `instance.listRuns`. |
| [run.history](names.md#name-run-history) (`engine.readHistory`) | Reads saved check entries and trace events together. | A noun leaves the action unclear. | Prefer `run.readHistory`. |
| [trace.write](names.md#name-trace-write) (`engine.writeTrace`) | Appends keyed evidence to a run's history. | Write could mean replace the trace. | Prefer `run.appendTrace`. |
| [runs.restore](names.md#name-runs-restore) (`engine.restoreRuns`) | Offers saved checkpoints for restoring an instance. | A plugin supplying checkpoints looks like the owner of recovery. | Remove the public request. |
| [call.list](names.md#name-call-list) | Lists commands recorded for a run. | Calls could mean plugin RPCs or queued engine verbs. | Remove the public request. |
| [instances.read](names.md#name-instances-read) (`engine.readInstances`) | Lists the projects currently served by the engine, including idle ones. | Read could mean load project settings. | Remove the public request. |
| [instances.changed](names.md#name-instances-changed) (`notices.sync`) | Tells the discovery plugin to look for work in one configured project. | Sounds like a settings notification. | Prefer `instance.discoverWork`. |
| [result.changed](names.md#name-result-changed) (`notices.result`) | Delivers one saved workflow check entry to the result observer. | Result could mean the whole workflow's outcome. | Prefer `run.checkResultSaved`. |
| [session.checked](names.md#name-session-checked) (`notices.checked`) | Asks the admission plugin whether work may proceed and which usage ceilings apply. | Sounds like a completed check. The reply can block the session. | Prefer `session.checkAdmission`. |
| [drafts.freeze](names.md#name-drafts-freeze) | Collects and validates proposed writes before settlement. | Freeze hides who settles the proposed writes. | Keep draft settlement inside the owner. |
| [workspace.open](names.md#name-workspace-open) (`runner.open`) | Acquires a working directory for one run. | Open could mean opening an editor. | Prefer `sandbox.openWorkspace`. |
| [workspace.close](names.md#name-workspace-close) (`runner.close`) | Releases a directory through its original runner. | Close leaves the workspace owner unclear. | Prefer `sandbox.closeWorkspace`. |
| [command.run (sandbox: execute one process)](names.md#name-command-run) (`runner.exec`) | The engine asks the sandbox runner to execute one process. | Command also means a CLI verb, a workflow script, a plugin verb or a saved engine instruction. | Prefer `sandbox.runProcess`. Alternatives are `sandbox.exec` and `runner.execute`. |
| [command.replay](names.md#name-command-replay) (`runner.replay`) | Reads command output after a saved offset. | Replay sounds like executing the process again. | Prefer `sandbox.readProcessOutput`. |
| [file.read](names.md#name-file-read) (`runner.read`) | Returns workspace file bytes encoded as base64 text. | The path could belong to the plugin or the host. | Prefer `workspace.readFile`. |
| [file.write](names.md#name-file-write) (`runner.write`) | Writes base64-encoded bytes to a workspace path. | The path could belong to the plugin or the host. | Prefer `workspace.writeFile`. |
| [credential.read](names.md#name-credential-read) (`readCredential`) | Resolves a credential reference to a redacted secret. | Read could mean list names or inspect metadata. | Prefer `credential.resolveReference`. |
| [tool.call](names.md#name-tool-call) | Bridges a session tool invocation to its implementation. | The tool name in the payload selects its provider. | Keep `tool.call`. |
| [session.prepare](names.md#name-session-prepare) (`harness.prepare`) | Builds the command, environment and credential references for an agent session. | Could mean provisioning a workspace. | Prefer `harness.prepareSession`. |
| [session.finish](names.md#name-session-finish) (`harness.finish`) | Interprets a process exit and output as a result, a question or a rejection. | Finish sounds like killing an active process. | Prefer `harness.readSessionOutcome`. |
| [login.check](names.md#name-login-check) (`checkLogin`) | Decides whether to admit a Studio visitor, display login or refuse access. | Could refer to an agent or tracker login. | Prefer `studio.checkLogin`. |
| [OWNER.page.read](names.md#name-type-owner-page-read) (`readPage`) | Reads one plugin's page for the selected instance, with its registered name in place of OWNER. | The owner prefix identifies which plugin supplies the page. | Keep `OWNER.page.read`. |
| [counts.page.read](names.md#name-counts-page-read) | Studio reads the counts page for one instance. | The counts prefix identifies the example page owner. | Keep `counts.page.read`. |
| [OWNER.cli.run](names.md#name-type-owner-cli-run) (`runCli`) | Invokes a command supplied by the named plugin. | The owner and CLI prefixes identify a plugin verb. | Keep `OWNER.cli.run`. |
| [counts.cli.run](names.md#name-counts-cli-run) | The CLI asks the counts plugin to run its verb. | The CLI prefix distinguishes the example verb from a sandbox process. | Keep `counts.cli.run`. |
| [counts.read](names.md#name-counts-read) | Counts the runs in one instance for the example tool, command and page. | The name omits what gets counted. | Prefer `counts.countRuns`. |
| [git.readHead](names.md#name-git-readhead) | The git plugin resolves a reference to its commit. | Head means a Git reference here. | Keep `git.readHead`. |
| [github.setField](names.md#name-github-setfield) | Sets or clears a field on a project board. | Field could mean part of an issue or a project card. | Prefer `github.setProjectField`. |
| [checkout.base](names.md#name-checkout-base) | Chooses a base and branch for a workflow checkout. | A noun hides the choice of branch and base. | Prefer `checkout.chooseBase`. |
| [checkout.token](names.md#name-checkout-token) | Provides credentials needed to access a checkout. | Token could mean a usage count. | Prefer `checkout.readCredential`. |
| [pull.export](names.md#name-pull-export) | Exports a patch from the tracker to a checkout. | The name omits what gets exported. | Prefer `pull.exportPatch`. |
| [pull.merge](names.md#name-pull-merge) | Merges a pull request and returns its branch and commit references. | The pull request is the object being merged. | Keep `pull.merge`. |
| [pull.read](names.md#name-pull-read) | Reads the number and diff of a matching pull request. | Read could mean fetching a branch. The reply describes a pull request. | Keep `pull.read`. |
| [pull.review](names.md#name-pull-review) | Submits a review and an optional line position in its comment. | Review could mean reading earlier reviews. | Prefer `pull.submitReview`. |
| [call.place](names.md#name-call-place) | Finds the issue and run to receive a command. | Place could mean dispatch an engine verb immediately. | Remove the public request. |
| [subject.close](names.md#name-subject-close) | Closes associated work items and returns their numbers. | Subject hides the tracker item being closed. | Remove the public request. |
| [subject.context](names.md#name-subject-context) | Builds prompt context from the issue, discussion and current run. | Context could mean engine or plugin context. | Remove the public request. |
| [subject.findWrite](names.md#name-subject-findwrite) | Finds the existing receipt for a proposed write. | Finding a draft differs from finding proof it was applied. | Prefer `tracker.findWriteReceipt`. |
| [subject.read](names.md#name-subject-read) | Reads one bound work item, including its title, body and events. | Subject could mean the run or its tracker item. | Remove the public request. |
| [subject.say](names.md#name-subject-say) | Posts text to the bound work item. | Say leaves the destination unclear. | Remove the public request. |
| [subject.setHeader](names.md#name-subject-setheader) | Updates the summary at the top of a work item. | Header could mean an HTTP header. | Prefer `tracker.setItemHeader`. |
| [subject.setStatus](names.md#name-subject-setstatus) | Publishes an external status with optional label names. | Tracker status and engine run status differ. | Prefer `tracker.setItemStatus`. |
| [subject.settle](names.md#name-subject-settle) | Applies a batch of writes with their operation identities. | Settle hides which plugin applies the writes. | Remove the public request. |
| [subject.start](names.md#name-subject-start) | Selects a workflow from tracker events and configured triggers. | Sounds like starting a run. The reply chooses a workflow. | Remove the public request. |
| [subject.status](names.md#name-subject-status) | Computes the external issue status for a run. | Could mean the run's saved status. | Prefer `tracker.readItemStatus`. |
| [subject.view](names.md#name-subject-view) | Builds issue views for a set of runs. | The name hides a read across several tracker items. | Remove the public request. |
| [subject.write](names.md#name-subject-write) | Applies one proposed external write and returns its receipt. | Write could mean updating a run record. | Remove the public request. |
| [subjects.events](names.md#name-subjects-events) | Reads tracker activity from a cursor. | The name omits the cursor read. | Remove the public request. |
| [subjects.find](names.md#name-subjects-find) | Searches the tracker's work items using filters. | Subjects hides the tracker search scope. | Remove the public request. |
| [tracker.notes](names.md#name-tracker-notes) | Returns the tracker's setup notes. | Notes could mean work item comments. | Prefer `tracker.readSetupNotes`. |
| [tracker.read](names.md#name-tracker-read) | Describes the repository origin and optional local mirror and push destination. | Read hides the repository connection details. | Remove the public request. |
| [step.agent](steps.md#step-contract) | The handler runs an agent and returns its outcome. | A kind name hides the handler action. | Prefer `step.runAgent`. |
| [step.command](steps.md#step-contract) | The handler runs a workflow script in the sandbox. | Command could mean an engine verb. | Prefer `step.runScript`. |
| [step.humanWait](steps.md#step-contract) | The handler waits for an answer and passes it forward. | Wait leaves the expected reply unclear. | Prefer `step.waitForAnswer`. |
| [release.confirm](steps.md#step-contract) | The example plugin asks for approval and reads the answer on resume. | Confirm sounds like approval has already been given. | Prefer `release.askApproval`. |

### Key meanings

| Use in contracts, examples or source | Proposed words (inferred) |
| --- | --- |
| Start or change, including a scheduled slot or bench case reused on retry | Retry ID for the call. A saved `startKey` is the start retry ID. |
| Incoming tracker delivery and its local receipt | Delivery ID. The plugin may use it as the retry ID. |
| Status or result hook, external write and its receipt | Notification ID for the hook. Write ID for one outgoing effect. |
| Plugin `keys`, settings paths and unclaimed trigger keys | Settings fields, settings path and trigger field. |
| Plugin entry in configuration, property in a map or record | Plugin name, entry ID or field name, according to what the lookup selects. |
| Identity used to serialize issue starts | Issue number today. Item lock ID if the target keeps the item. |
| Runner environment and credential dictionaries | Environment variable name or credential reference. |
| GitHub App signing key and provider API key | App private key and API credential. |

Current ownership checks compare the subject's plugin with the tracker selected for the write. Some listing and start paths still read the ID as an issue number. The item, a delivery for that item and the destination thread can all have different IDs. <!-- code: src/event.ts src/dispatch.ts src/run/start.ts src/requests.ts src/keys.ts src/plugins/runners/env.ts -->

## Two-source proof

After D2, run one answer workflow from two plugins. Each chooses when to call the same engine action, [run.start](names.md#name-run-start). Its first step reads input.txt and asks a question. Restart while waiting, answer through [run.tell](names.md#name-run-tell), and have the final step write result.txt. Restart again and verify one start, one delivery and a preserved reply destination. Exercise a missing handler, duplicate registration, ambiguous provider choice and a saved subject whose original owner is absent. This is a proposed test.

## Decisions kept in chat

- **D15**. HTTPS requirements are remote deployment policy.
- **D16**. Who may expand tool access or load code is operator security policy.
- **D17**. Scanning outgoing bytes for supplied credentials is publication policy.
- **D19**. Which gesture retries a parked engine error is retry policy. The explicit resume command and parked state are described here.
- **D20**. Whether equality blocks spending is limits policy.
- **D22**. Which missed schedule slots to replay is scheduler policy.
- **D23**. Which action authorizes withheld issue text is tracker trust policy.
- **D24**. Whether older comment edits can steer work is tracker input policy.
- **D26**. A live test repository and the loop gate concern integration process.
- **D27**. Contributor communication and handoff timing concern process.
- **D28**. Studio routes, reader placement and catalog layout are a Studio refactor.
- **D29**. Studio naming, formatting and row layout concern presentation.
- **D30**. Builder holds and check-in intervals concern process.
- **D31**. Bot follow-ups concern the Kit queue.
- **D32**. Client contracts and gap closure concern Kit.
- **D33**. Issue closure and migration actions concern Kit.
- **D34**. Decision-log cleanup concerns Kit documentation.
- **D35**. Filing the slide-release issue concerns release process.

Within D43, tracker gestures and labels remain tracker policy. Within D42, CLI renaming stays with the command design. The unnumbered loop restart, startup label selection and human-merge label choices remain operational or tracker policy.
